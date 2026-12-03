// Session backend for the plugin: it is fed by Claude Code hook events instead of driving the
// Agent SDK. It never sees credentials; it only knows about sessions that are open on this
// computer and have the plugin loaded.
//
// By default it never starts Claude Code. When the owner turns "start from watch" on, the agent
// passes a `launcher` that runs the user's own installed `claude` in a folder Claude Code was
// already used in; such a session reports back through the same hooks as any other.
//
// It exposes the same surface as SessionManager, so the HTTP API, encryption, relay and push
// code are shared with the SDK bridge.
import crypto from 'node:crypto';
import path from 'node:path';
import { HttpError, briefTool, clip, truncateSummary, DEFAULT_CONFIRM_PATTERN } from './core.js';

/**
 * A prompt that opens with an app-generated tag: `<wake …>`, `<relay …>` or any hyphenated tag such
 * as `<task-notification>`. Attached files (`@"/path/x.png"`) may come before the tag.
 */
const APP_TAG = /^<(wake|relay|[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+)[\s>/]/;
const LEADING_FILES = /^(?:@"[^"]*"\s*|@'[^']*'\s*)+/;
/** @returns {'wake' | 'app' | null} what kind of app-written prompt this is; null for one a person wrote */
export function appMessage(text) {
  const tag = APP_TAG.exec(String(text ?? '').trimStart().replace(LEADING_FILES, ''))?.[1];
  return tag ? (tag === 'wake' ? 'wake' : 'app') : null;
}

/** Names the desktop app gives a session before it has a real one: better than nothing, worse than any other. */
const PLACEHOLDER_TITLE = /^(Local session \(from a project\)|Remote Control session\b.*)$/;

/** The question a finished turn left for its owner, as the hook read it; null when there is none. */
function cleanAsk(ask) {
  const question = typeof ask?.question === 'string' ? clip(ask.question.replace(/\s+/g, ' ').trim(), 200) : '';
  if (!question) return null;
  const options = (Array.isArray(ask.options) ? ask.options : [])
    .filter((o) => typeof o === 'string' && o.trim())
    .map((o) => clip(o.trim(), 40))
    .slice(0, 4);
  return { question, options };
}

/**
 * A short, readable title from a typed prompt: attached-file references (`@"/path/x.png"`, `@src/a.js`),
 * image markers and tagged blocks are dropped. Empty when nothing readable is left.
 */
export function titleFrom(text) {
  const plain = String(text ?? '')
    .replace(/<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/@"[^"]*"|@'[^']*'|(^|\s)@[^\s@]*[/.][^\s]*/g, ' ')
    .replace(/\[(Image|Pasted text)[^\]]*\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return /[\p{L}\p{N}]/u.test(plain) ? clip(plain, 80) : '';
}

const MAX_EVENTS = 2000;
/** How the wake hook introduces a prompt that came from the watch (see plugin/bin/hook.mjs). */
export const WAKE_PREFIX = 'The user sent the following message from their watch';

export class HookSessionManager {
  /**
   * @param {{config?: object, now?: () => number, dirs?: Record<string, number>, saveDirs?: (d: Record<string, number>) => void,
   *   launcher?: null | ((o: {sessionId: string, dir: string, text: string, resume: boolean}) => {kill: () => void, exited: Promise<{code: number|null}>})}} [deps]
   */
  constructor({ config = {}, now = Date.now, launcher = null, dirs = {}, saveDirs = () => {}, saved = null, onChange = null, handover = null } = {}) {
    this.now = now;
    this.launcher = launcher;
    this.saveDirs = saveDirs;
    /** Folders Claude Code has been used in on this computer (dir -> last seen). The only places a session may be started. */
    this.knownDirs = new Map(Object.entries(dirs ?? {}).filter(([d, t]) => path.isAbsolute(d) && Number.isFinite(t)));
    /** Sessions started from the watch: session id -> the running process, or null between turns. */
    this.owned = new Map();
    this.config = {
      /** Give up waiting for the watch shortly before Claude Code's own 10-minute hook limit. */
      permissionWaitMs: 9 * 60 * 1000,
      /** A session that no longer listens (its wake hook is gone) is dropped after this long without a sign of life. */
      staleSessionMs: 12 * 60 * 60 * 1000,
      /** Nothing is kept longer than this, and nothing older is restored. */
      maxSessionAgeMs: 30 * 24 * 60 * 60 * 1000,
      /** After a restart, the wake hooks of open sessions need a moment to find the new agent. */
      settleMs: 90_000,
      maxKnownDirs: 30,
      maxLaunched: 3,
      handoverWaitMs: 15_000,
      /** How long a session started ahead of its prompt waits for that prompt. */
      prepareTtlMs: 120_000,
      confirmPattern: DEFAULT_CONFIRM_PATTERN,
      ...config,
    };
    this.confirmRe = this.config.confirmPattern ? new RegExp(this.config.confirmPattern, 'i') : null;
    /** @type {Map<string, {sessionId: string, dir: string|null, title: string, status: string, last: object|null, startedAt: number, seenAt: number, messages: object[]}>} */
    this.runs = new Map();
    this.permissions = new Map();
    /** session id -> resolver of the wake hook that is currently waiting for a dictated prompt */
    this.wakers = new Map();
    /** Claude Code started ahead of its prompt (see prepare): {sessionId, dir, proc, timer}. */
    this.prepared = null;
    /** Ids of such starts that were given up: their late hook events are not sessions. */
    this.discarded = new Set();
    this.events = [];
    this.seq = 0;
    this.waiters = new Set();
    this.onChange = onChange;
    /** Moves a finished watch-started session into the desktop app, so it is listed there too. Resolves true when the app took it. */
    this.handover = handover;
    this.bootAt = this.now();
    this.#restore(saved);
  }

  /** What survives a restart of the agent: the session list as the watch last saw it. */
  snapshot() {
    return {
      runs: [...this.runs.values()].map(({ queued, turn, handing, ...s }) => s),
      owned: [...this.owned.keys()],
    };
  }

  #restore(saved) {
    for (const s of Array.isArray(saved?.runs) ? saved.runs : []) {
      if (!s || typeof s.sessionId !== 'string' || !Array.isArray(s.messages)) continue;
      if (this.now() - (s.seenAt ?? 0) > this.config.maxSessionAgeMs) continue;
      // Whatever was running or waiting for an answer then is not known to be now.
      // Older versions recorded some app-written prompts as if the person had typed them.
      const messages = s.messages.filter((m) => !(m?.role === 'user' && appMessage(m.text)));
      this.runs.set(s.sessionId, { ...s, messages, status: 'idle', turn: null });
    }
    if (this.launcher) for (const id of saved?.owned ?? []) if (this.runs.has(id)) this.owned.set(id, null);
  }

  static capabilities = { prompt: true, start: false, interrupt: false, fork: false, history: false };

  // ---- events (same contract as SessionManager) ----------------------------

  emit(sessionId, type, data = {}) {
    const ev = { seq: ++this.seq, ts: this.now(), sessionId, type, ...data };
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    for (const w of [...this.waiters]) w(ev);
    this.onChange?.();
    return ev;
  }

  #since(after, sessionId) {
    return this.events.filter((e) => e.seq > after && (!sessionId || e.sessionId === sessionId));
  }

  waitEvents({ after = 0, sessionId, waitMs = 0, signal } = {}) {
    if (after > this.seq) after = 0;
    const ready = this.#since(after, sessionId);
    if (ready.length || waitMs <= 0) return Promise.resolve({ events: ready, cursor: this.seq });
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.waiters.delete(onEvent);
        resolve({ events: this.#since(after, sessionId), cursor: this.seq });
      };
      const onEvent = (ev) => {
        if (!sessionId || ev.sessionId === sessionId) finish();
      };
      const timer = setTimeout(finish, waitMs);
      this.waiters.add(onEvent);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  subscribe(fn) {
    this.waiters.add(fn);
    return () => this.waiters.delete(fn);
  }

  // ---- hook events ---------------------------------------------------------

  /** The session's own name in the host app, when the hook could read one, beats a title made from a prompt. */
  #appTitle(s, input) {
    const title = typeof input.session_title === 'string' ? clip(input.session_title.replace(/\s+/g, ' ').trim(), 80) : '';
    if (!title || this.owned.has(s.sessionId)) return;
    if (PLACEHOLDER_TITLE.test(title)) {
      // What the app itself shows for this session until it has a name: the watch shows the same.
      if (!s.titled) s.title = title;
      return;
    }
    s.title = title;
    s.titled = true;
  }

  #session(input) {
    const id = String(input.session_id ?? '');
    if (!id) throw new HttpError(400, 'session_id_required');
    let s = this.runs.get(id);
    if (!s) {
      const dir = typeof input.cwd === 'string' ? input.cwd : null;
      s = {
        sessionId: id, dir, title: dir ? path.basename(dir) : 'Session', titled: false,
        status: 'idle', last: null, startedAt: this.now(), seenAt: this.now(), messages: [],
      };
      this.runs.set(id, s);
      this.emit(id, 'status', { status: 'idle' });
    }
    if (!s.dir && typeof input.cwd === 'string') s.dir = input.cwd;
    s.seenAt = this.now();
    if (s.dir) this.#noteDir(s.dir);
    return s;
  }

  #noteDir(dir) {
    if (!path.isAbsolute(dir)) return;
    const fresh = !this.knownDirs.has(dir);
    const before = this.knownDirs.get(dir) ?? 0;
    this.knownDirs.set(dir, this.now());
    if (!fresh && this.now() - before < 60_000) return; // do not rewrite the file on every hook
    const keep = [...this.knownDirs].sort((a, b) => b[1] - a[1]).slice(0, this.config.maxKnownDirs);
    this.knownDirs = new Map(keep);
    try {
      this.saveDirs(Object.fromEntries(keep));
    } catch {
      /* the list is a convenience */
    }
  }

  #setStatus(s, status) {
    if (s.status === status) return;
    s.status = status;
    this.emit(s.sessionId, 'status', { status });
  }

  /** A new turn begins: the previous reply moves from "latest" into the history. */
  #rollLast(s) {
    if (s.last?.full) this.#remember(s, 'assistant', s.last.full);
    s.last = null;
  }

  #remember(s, role, text) {
    s.messages.push({ id: crypto.randomUUID(), role, text: clip(text, 1500) });
    if (s.messages.length > 12) s.messages.splice(0, s.messages.length - 12);
  }

  /**
   * Handle one hook event. Resolves with the hook's decision, if the event has one.
   * @param {object} input the JSON Claude Code passes to the hook
   * @param {{signal?: AbortSignal}} [opts] aborted when the hook process goes away (answered locally)
   */
  async handleHook(input, { signal } = {}) {
    const event = input?.hook_event_name;
    // Claude Code started ahead of its prompt is not a session yet: nobody has asked it anything.
    if (this.prepared?.sessionId === input?.session_id || this.discarded.has(input?.session_id)) return {};
    if (event === 'SessionEnd') {
      const id = String(input.session_id ?? '');
      // A session started from the watch ends its process after every turn; it stays listed so the
      // reply can be read and a follow-up can resume it.
      if (this.owned.has(id)) return {};
      if (this.runs.delete(id)) {
        this.#dropPermissions(id, 'session closed');
        this.wakers.get(id)?.(null);
        this.emit(id, 'status', { status: 'closed' });
      }
      return {};
    }
    const s = this.#session(input);
    switch (event) {
      case 'SessionStart':
        if (this.owned.get(s.sessionId) && s.status === 'running') this.emit(s.sessionId, 'text', { text: 'Claude Code is up. Reading your message…' });
        return {};
      case 'UserPromptSubmit': {
        const text = String(input.prompt ?? '').trim();
        // The host app also submits its own messages as prompts (`<wake reason="mention" …>`,
        // `<task-notification>`, …). Those are not something the person typed: never show them.
        const kind = appMessage(text);
        const app = kind !== null;
        // Who began this turn decides whether its end is worth an alert: the person, or the app itself
        // (a `<wake>` from a channel is the app talking to a background session).
        s.turn = kind ?? 'user';
        s.ask = null;
        this.#appTitle(s, input);
        if (text && !app) {
          const title = titleFrom(text);
          if (!s.titled && title && !text.startsWith(WAKE_PREFIX)) {
            s.title = title;
            s.titled = true;
          }
          // A prompt sent from the watch was recorded when it was sent.
          if (text.startsWith(WAKE_PREFIX)) {
            /* the watch's own prompt coming back through the wake hook: already recorded */
          } else if (s.messages.at(-1)?.role !== 'user' || s.messages.at(-1).text !== clip(text, 1500)) {
            s.remote = false; // typed at the computer
            this.#rollLast(s);
            this.#remember(s, 'user', text);
          }
        }
        this.#setStatus(s, 'running');
        return {};
      }
      case 'PreToolUse':
        this.#setStatus(s, 'running');
        this.emit(s.sessionId, 'tool', { name: input.tool_name, detail: briefTool(input.tool_name, input.tool_input) });
        return {};
      case 'Stop': {
        const full = String(input.last_assistant_message ?? '').trim();
        const turn = s.turn ?? 'user';
        s.turn = null;
        this.#appTitle(s, input);
        s.replied = true;
        this.#dropPermissions(s.sessionId, 'turn ended');
        s.status = 'idle';
        // A turn the app began is announced only when it ends with something to read, and a channel
        // wake never is: those sessions answer through tools, all day, with nobody waiting.
        const silent = turn === 'wake' || (turn === 'app' && !full);
        s.ask = cleanAsk(input.session_ask);
        if (full || !silent) {
          s.last = { summary: truncateSummary(full) || 'Finished.', full: clip(full, 6000), isError: false, at: this.now(), ...(s.ask ? { ask: s.ask } : {}) };
        }
        // `remote`: the watch asked for this turn, so its owner is waiting for the answer there.
        if (!silent) this.emit(s.sessionId, 'reply', s.remote ? { ...s.last, remote: true } : s.last);
        this.emit(s.sessionId, 'status', { status: 'idle' });
        return {};
      }
      case 'Notification':
        if (input.notification_type === 'idle_prompt') this.#setStatus(s, 'idle');
        return {};
      case 'PermissionRequest':
        return this.#askPermission(s, input, signal);
      default:
        return {};
    }
  }

  // ---- permissions ---------------------------------------------------------

  #askPermission(s, input, signal) {
    const tool = String(input.tool_name ?? 'Tool');
    const isQuestion = tool === 'AskUserQuestion' && Array.isArray(input.tool_input?.questions);
    const id = crypto.randomUUID();
    const permission = {
      id, sessionId: s.sessionId, tool,
      kind: isQuestion ? 'question' : 'tool',
      title: clip(tool, 160),
      detail: isQuestion ? '' : briefTool(tool, input.tool_input),
      outward: Boolean(this.confirmRe?.test(tool)),
      questions: isQuestion
        ? input.tool_input.questions.map((q) => ({
            question: clip(String(q.question ?? ''), 300),
            options: (q.options ?? []).map((o) => clip(String(o.label ?? o), 80)),
          }))
        : undefined,
      createdAt: this.now(),
    };
    return new Promise((resolve) => {
      const settle = (decision, output) => {
        if (!this.permissions.delete(id)) return;
        clearTimeout(timer);
        this.emit(s.sessionId, 'permission_resolved', { id, decision });
        if (s.status === 'needs_approval' && ![...this.permissions.values()].some((p) => p.sessionId === s.sessionId)) {
          this.#setStatus(s, 'running');
        }
        resolve(output);
      };
      // No answer from the watch: return nothing, so the dialog on the computer stays in charge.
      const timer = setTimeout(() => settle('timeout', {}), this.config.permissionWaitMs);
      signal?.addEventListener('abort', () => settle('answered_locally', {}), { once: true });
      this.permissions.set(id, { ...permission, input: input.tool_input ?? {}, settle });
      s.status = 'needs_approval';
      this.emit(s.sessionId, 'permission', { permission });
      this.emit(s.sessionId, 'status', { status: 'needs_approval' });
    });
  }

  #dropPermissions(sessionId, _reason) {
    for (const p of [...this.permissions.values()]) {
      if (p.sessionId === sessionId) p.settle('cancelled', {});
    }
  }

  pendingPermissions(sessionId) {
    return [...this.permissions.values()]
      .filter((p) => !sessionId || p.sessionId === sessionId)
      .map(({ input, settle, ...pub }) => pub);
  }

  answerPermission(id, { decision, message, answers } = {}) {
    const p = this.permissions.get(id);
    if (!p) throw new HttpError(404, 'permission_not_found');
    const wrap = (d) => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: d } });
    if (decision === 'allow') {
      const updatedInput = p.kind === 'question' && answers && typeof answers === 'object' ? { ...p.input, answers } : undefined;
      p.settle('allow', wrap({ behavior: 'allow', ...(updatedInput ? { updatedInput } : {}) }));
    } else if (decision === 'deny') {
      p.settle('deny', wrap({ behavior: 'deny', message: clip(String(message || 'Denied from the watch.'), 500) }));
    } else {
      throw new HttpError(400, 'decision_must_be_allow_or_deny');
    }
    return { ok: true };
  }

  // ---- dictated prompts into an open session --------------------------------

  /**
   * Called by the wake hook. Resolves with a prompt for the session, or null when the hook should
   * exit quietly (a newer wake hook exists, the session closed, or the wait ran out).
   */
  waitForPrompt(sessionId, { waitMs, signal } = {}) {
    if (this.wakers.has(sessionId)) return Promise.resolve(null); // one waiter per session is enough
    return new Promise((resolve) => {
      const done = (value) => {
        if (this.wakers.get(sessionId) !== done) return;
        this.wakers.delete(sessionId);
        clearTimeout(timer);
        resolve(value);
      };
      const timer = waitMs ? setTimeout(() => done(null), waitMs) : null;
      signal?.addEventListener('abort', () => done(null), { once: true });
      this.wakers.set(sessionId, done);
    });
  }

  async prompt(id, { text } = {}) {
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'prompt_required');
    const s = this.runs.get(id);
    if (!s) throw new HttpError(404, 'session_not_found');
    if (s.status !== 'idle') throw new HttpError(409, 'session_busy');
    const waker = this.wakers.get(id);
    const resumable = Boolean(this.launcher) && this.owned.has(id);
    // On its way into the desktop app after a reply: it listens there in a moment.
    const arriving = Boolean(s.handing) || (s.handed && !this.owned.has(id) && this.now() - (s.handedAt ?? 0) < this.config.handoverWaitMs);
    if (!waker && !resumable && !arriving) throw new HttpError(409, 'session_not_listening');
    const clean = text.trim().slice(0, 8000);
    const closing = !waker && !arriving && this.owned.get(id); // it has replied; its process is still on the way out
    if (!waker && !arriving && !closing) this.#checkRoom();
    this.#rollLast(s);
    this.#remember(s, 'user', clean);
    s.turn = 'user';
    s.remote = true;
    s.ask = null;
    this.#setStatus(s, 'running');
    if (waker) waker(clean);
    else if (closing) s.queued = clean;
    else if (arriving) {
      // Answer the watch now and deliver when the app has the session: the move takes seconds.
      this.emit(id, 'text', { text: 'Opening the session in the Claude app…' });
      void this.#deliverLate(s, clean);
    } else this.#launch(s, clean, true);
    return { sessionId: id };
  }

  /** Hand a prompt to a session that is being moved into the desktop app, once it listens there. */
  async #deliverLate(s, text) {
    const id = s.sessionId;
    if (s.handing) await s.handing;
    let waker = this.wakers.get(id);
    if (!waker && s.handed && !this.owned.has(id)) waker = await this.#awaitWaker(id, this.config.handoverWaitMs);
    if (this.runs.get(id) !== s || s.status !== 'running') return; // closed, or answered some other way
    if (waker) return waker(text);
    // The app did not take it: it is still a background session, so run the turn here.
    if (this.launcher && this.owned.has(id) && !this.owned.get(id)) {
      try {
        this.#checkRoom();
        return this.#launch(s, text, true);
      } catch {
        /* no room: reported below */
      }
    }
    const summary = 'This session is not listening on the computer right now. Open it there and send the message again.';
    s.turn = null;
    s.last = { summary, full: summary, isError: true, at: this.now() };
    this.emit(id, 'reply', s.last);
    this.#setStatus(s, 'idle');
  }

  #checkRoom() {
    const running = [...this.owned.values()].filter(Boolean).length + (this.prepared ? 1 : 0);
    if (running >= this.config.maxLaunched) throw new HttpError(429, 'too_many_running');
  }

  /** @param ready a process started ahead of this prompt (see prepare): it only needs the text */
  #launch(s, text, resume, ready = null) {
    s.replied = false;
    let proc;
    try {
      if (ready) ready.send(text);
      proc = ready ?? this.launcher({ sessionId: s.sessionId, dir: s.dir, text, resume, name: s.title });
    } catch {
      proc = { kill() {}, exited: Promise.resolve({ code: -1 }) };
    }
    this.owned.set(s.sessionId, proc);
    void proc.exited.then(({ code, output }) => {
      if (this.owned.get(s.sessionId) !== proc) return;
      this.owned.set(s.sessionId, null);
      if (!this.runs.has(s.sessionId)) return;
      this.#dropPermissions(s.sessionId, 'process ended');
      if (s.queued && !proc.stopped) {
        const next = s.queued;
        s.queued = null;
        return this.#launch(s, next, true);
      }
      s.queued = null;
      // The Stop hook brings the reply. When that hook was cancelled (a busy computer), what the
      // run printed is the same reply: better than telling the watch there was none.
      const printed = typeof output === 'string' ? output.trim() : '';
      if (!s.replied && code === 0 && !proc.stopped && printed) {
        s.replied = true;
        s.turn = null;
        s.last = { summary: truncateSummary(printed) || 'Finished.', full: clip(printed, 6000), isError: false, at: this.now() };
        this.emit(s.sessionId, 'reply', { ...s.last, remote: true });
      }
      if (!s.replied) {
        const summary = proc.stopped
          ? 'Stopped from the watch.'
          : code === 0
            ? 'Finished without a reply.'
            : 'Claude Code could not run this. Check that the `claude` command works in a terminal on this computer.';
        s.last = { summary, full: summary, isError: !proc.stopped && code !== 0, at: this.now() };
        this.emit(s.sessionId, 'reply', s.last);
      }
      s.seenAt = this.now();
      s.status = 'idle';
      this.emit(s.sessionId, 'status', { status: 'idle' });
      if (s.replied && code === 0 && !proc.stopped) this.#handOver(s);
    });
  }

  /**
   * A session started from the watch would otherwise exist only in the background. Once its turn
   * is over, give it to the desktop app: it shows up in the app's list like any other session, and
   * from then on it is the app's session, which the watch follows and prompts through its hooks.
   */
  #handOver(s) {
    if (!this.handover || s.handing) return;
    const id = s.sessionId;
    s.handing = Promise.resolve()
      .then(() => this.handover({ sessionId: id, dir: s.dir, name: s.title }))
      .catch(() => false)
      .then((ok) => {
        s.handing = null;
        // Not taken, or a new turn began here in the meantime: it stays a background session.
        if (!ok || this.owned.get(id) !== null) return false;
        this.owned.delete(id);
        s.handed = true;
        s.handedAt = this.now();
        this.onChange?.();
        return true;
      });
  }

  /** The app opens a session it was given a moment before its hooks start listening. */
  async #awaitWaker(id, waitMs) {
    const until = Date.now() + waitMs;
    while (!this.wakers.has(id) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    return this.wakers.get(id);
  }

  /**
   * A recording for a new session has begun on the watch. Start Claude Code in that folder now, so
   * it is up by the time the words arrive. It is sent nothing yet, shows up nowhere, and is stopped
   * if no prompt follows. Needs a launcher whose process can be handed its prompt later (`send`).
   */
  async prepare({ dir } = {}) {
    if (!this.launcher) throw new HttpError(501, 'not_supported');
    if (typeof dir !== 'string' || !this.knownDirs.has(dir)) throw new HttpError(403, 'dir_not_allowed');
    const giveUp = (p) => {
      p.timer = setTimeout(() => this.stopPrepared(), this.config.prepareTtlMs);
      p.timer.unref?.();
    };
    if (this.prepared?.dir === dir) {
      clearTimeout(this.prepared.timer);
      giveUp(this.prepared);
      return { prepared: true };
    }
    this.stopPrepared();
    try {
      this.#checkRoom();
    } catch {
      return { prepared: false }; // no room now: the start itself will say so, or find room by then
    }
    const sessionId = crypto.randomUUID();
    let proc;
    try {
      proc = this.launcher({ sessionId, dir, text: null, resume: false });
    } catch {
      return { prepared: false };
    }
    if (typeof proc?.send !== 'function') {
      proc?.kill?.();
      return { prepared: false };
    }
    const p = { sessionId, dir, proc, timer: null };
    giveUp(p);
    this.prepared = p;
    void proc.exited.then(() => {
      if (this.prepared !== p) return;
      clearTimeout(p.timer);
      this.prepared = null;
      this.#discard(sessionId);
    });
    return { prepared: true };
  }

  /** Stop Claude Code that was started ahead of a prompt which never came. */
  stopPrepared() {
    const p = this.prepared;
    if (!p) return;
    this.prepared = null;
    clearTimeout(p.timer);
    this.#discard(p.sessionId);
    p.proc.kill();
  }

  #discard(id) {
    this.discarded.add(id);
    if (this.discarded.size > 20) this.discarded.delete(this.discarded.values().next().value);
  }

  /** Start a session in a folder Claude Code was already used in. Off unless the owner enabled it. */
  async start({ dir, prompt } = {}) {
    if (!this.launcher) throw new HttpError(501, 'not_supported');
    if (typeof prompt !== 'string' || !prompt.trim()) throw new HttpError(400, 'prompt_required');
    if (typeof dir !== 'string' || !this.knownDirs.has(dir)) throw new HttpError(403, 'dir_not_allowed');
    // Claude Code may already be up in this folder, started when the recording began.
    let ready = null;
    if (this.prepared?.dir === dir) {
      ready = this.prepared;
      this.prepared = null;
      clearTimeout(ready.timer);
    } else {
      this.stopPrepared();
      this.#checkRoom();
    }
    const text = prompt.trim().slice(0, 8000);
    const sessionId = ready?.sessionId ?? crypto.randomUUID();
    const s = {
      sessionId, dir, title: titleFrom(text) || path.basename(dir), titled: true, turn: 'user', remote: true,
      status: 'running', last: null, startedAt: this.now(), seenAt: this.now(), messages: [],
    };
    this.runs.set(sessionId, s);
    this.#remember(s, 'user', text);
    this.emit(sessionId, 'status', { status: 'running' });
    this.#launch(s, text, false, ready?.proc);
    // Claude Code takes a while to come up: say so, or the watch shows nothing for that long.
    this.emit(sessionId, 'text', { text: ready ? 'Claude Code is up. Reading your message…' : 'Starting Claude Code…' });
    return { sessionId };
  }

  /** Stop the running turn of a session that was started from the watch. */
  async interrupt(id) {
    const proc = this.owned.get(id);
    if (!proc) throw new HttpError(this.owned.has(id) ? 409 : 501, this.owned.has(id) ? 'not_running' : 'not_supported');
    proc.stopped = true;
    proc.kill();
    return { ok: true };
  }

  // ---- listing ---------------------------------------------------------------

  #prune() {
    for (const [id, s] of this.runs) {
      if (this.owned.get(id)) continue; // still running
      // A session whose wake hook is still waiting is open in Claude Code, however long it has been quiet.
      const quiet = this.now() - s.seenAt;
      if (quiet <= this.config.maxSessionAgeMs && (this.wakers.has(id) || this.now() - this.bootAt < this.config.settleMs)) continue;
      if (quiet > this.config.staleSessionMs) {
        this.runs.delete(id);
        this.owned.delete(id);
        this.wakers.get(id)?.(null);
      }
    }
  }

  #public(s) {
    return {
      id: s.sessionId, title: s.title, dir: s.dir,
      project: s.dir ? path.basename(s.dir) : 'unknown', branch: null,
      lastModified: s.seenAt, status: s.status,
      // The turn ended with a question for the owner: the app marks such a session as waiting for them.
      ...(s.ask && s.status === 'idle' ? { ask: s.ask } : {}),
    };
  }

  async listSessions({ dir } = {}) {
    this.#prune();
    return [...this.runs.values()]
      .filter((s) => !dir || s.dir === dir)
      .map((s) => this.#public(s))
      .sort((a, b) => b.lastModified - a.lastModified);
  }

  async listProjects() {
    const byDir = new Map();
    for (const s of await this.listSessions()) {
      if (!s.dir) continue;
      const p = byDir.get(s.dir) ?? { dir: s.dir, name: s.project, sessions: 0, lastModified: 0, active: 0 };
      p.sessions += 1;
      p.lastModified = Math.max(p.lastModified, s.lastModified);
      if (s.status !== 'idle') p.active += 1;
      byDir.set(s.dir, p);
    }
    // With start-from-watch on, every folder Claude Code was used in is offered for a new session.
    if (this.launcher) {
      for (const [dir, at] of this.knownDirs) {
        if (!byDir.has(dir)) byDir.set(dir, { dir, name: path.basename(dir), sessions: 0, lastModified: at, active: 0 });
      }
    }
    return [...byDir.values()].sort((a, b) => b.lastModified - a.lastModified);
  }

  async getSession(id) {
    const s = this.runs.get(id);
    if (!s) throw new HttpError(404, 'session_not_found');
    return {
      session: this.#public(s),
      messages: s.messages,
      last: s.last,
      permissions: this.pendingPermissions(id),
      cursor: this.seq,
    };
  }

  /** Sessions currently known to be open (used to decide when the agent may exit). */
  openCount() {
    this.#prune();
    return this.runs.size;
  }
}
