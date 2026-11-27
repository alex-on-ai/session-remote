// Session backend for the plugin: it is fed by Claude Code hook events instead of driving the
// Agent SDK. It never starts Claude Code and never sees credentials; it only knows about sessions
// that are open on this computer and have the plugin loaded.
//
// It exposes the same surface as SessionManager, so the HTTP API, encryption, relay and push
// code are shared with the SDK bridge.
import crypto from 'node:crypto';
import path from 'node:path';
import { HttpError, briefTool, clip, truncateSummary, DEFAULT_CONFIRM_PATTERN } from './core.js';

const MAX_EVENTS = 2000;

export class HookSessionManager {
  /** @param {{config?: object, now?: () => number}} [deps] */
  constructor({ config = {}, now = Date.now } = {}) {
    this.now = now;
    this.config = {
      /** Give up waiting for the watch shortly before Claude Code's own 10-minute hook limit. */
      permissionWaitMs: 9 * 60 * 1000,
      staleSessionMs: 12 * 60 * 60 * 1000,
      confirmPattern: DEFAULT_CONFIRM_PATTERN,
      ...config,
    };
    this.confirmRe = this.config.confirmPattern ? new RegExp(this.config.confirmPattern, 'i') : null;
    /** @type {Map<string, {sessionId: string, dir: string|null, title: string, status: string, last: object|null, startedAt: number, seenAt: number, messages: object[]}>} */
    this.runs = new Map();
    this.permissions = new Map();
    /** session id -> resolver of the wake hook that is currently waiting for a dictated prompt */
    this.wakers = new Map();
    this.events = [];
    this.seq = 0;
    this.waiters = new Set();
  }

  static capabilities = { prompt: true, start: false, interrupt: false, fork: false, history: false };

  // ---- events (same contract as SessionManager) ----------------------------

  emit(sessionId, type, data = {}) {
    const ev = { seq: ++this.seq, ts: this.now(), sessionId, type, ...data };
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    for (const w of [...this.waiters]) w(ev);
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
    s.seenAt = this.now();
    return s;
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
    if (event === 'SessionEnd') {
      const id = String(input.session_id ?? '');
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
        return {};
      case 'UserPromptSubmit': {
        const text = String(input.prompt ?? '').trim();
        if (text) {
          if (!s.titled) {
            s.title = clip(text.replace(/\s+/g, ' '), 80);
            s.titled = true;
          }
          this.#rollLast(s);
          this.#remember(s, 'user', text);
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
        s.last = { summary: truncateSummary(full) || 'Finished.', full: clip(full, 6000), isError: false, at: this.now() };
        this.#dropPermissions(s.sessionId, 'turn ended');
        s.status = 'idle';
        this.emit(s.sessionId, 'reply', s.last);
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
    if (!waker) throw new HttpError(409, 'session_not_listening');
    const clean = text.trim().slice(0, 8000);
    this.#rollLast(s);
    this.#remember(s, 'user', clean);
    this.#setStatus(s, 'running');
    waker(clean);
    return { sessionId: id };
  }

  async start() {
    throw new HttpError(501, 'not_supported');
  }

  async interrupt() {
    throw new HttpError(501, 'not_supported');
  }

  // ---- listing ---------------------------------------------------------------

  #prune() {
    for (const [id, s] of this.runs) {
      if (this.now() - s.seenAt > this.config.staleSessionMs) {
        this.runs.delete(id);
        this.wakers.get(id)?.(null);
      }
    }
  }

  #public(s) {
    return {
      id: s.sessionId, title: s.title, dir: s.dir,
      project: s.dir ? path.basename(s.dir) : 'unknown', branch: null,
      lastModified: s.seenAt, status: s.status,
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
