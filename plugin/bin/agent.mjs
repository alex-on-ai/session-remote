#!/usr/bin/env node
// The plugin's background agent: one per computer, started by the first hook that needs it and
// gone a few minutes after the last session closes. It keeps the list of open sessions, holds
// approval requests until the watch (or the keyboard) answers, and keeps the outbound connection
// to the relay. It never reads Claude credentials. It starts Claude Code only when the owner has
// turned "start from watch" on, and then only the `claude` command that is already installed.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuthStore } from '../lib/auth.js';
import { makeAudit } from '../lib/audit.js';
import { cleanQuickReplies, computerName } from '../lib/core.js';
import { loadBridgeKey } from '../lib/e2e.js';
import { HookSessionManager } from '../lib/hook-sessions.js';
import { Pusher, makeTransport } from '../lib/push.js';
import { connectRelay, loadRelayCredentials } from '../lib/relay-client.js';
import { createServer } from '../lib/server.js';
import { makeTranscriber } from '../lib/transcribe.js';
import { HOME, agentFile, hostName, reachAgent, readJson, readSettings } from './common.mjs';
import { historyDirs, mergeDirs } from './history-dirs.mjs';

const IDLE_EXIT_MS = Number(process.env.SESSION_REMOTE_IDLE_EXIT_MS ?? 10 * 60 * 1000);
fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
const logFile = path.join(HOME, 'agent.log');
const log = (...a) => {
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 1_000_000) fs.renameSync(logFile, `${logFile}.1`);
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${a.join(' ')}\n`, { mode: 0o600 });
  } catch {
    /* logging is best effort */
  }
};

// One agent per computer.
const existing = readJson(agentFile());
// A registered agent that is merely slow to answer still owns its sessions: leave it be.
if (existing?.pid && existing.pid !== process.pid && (await reachAgent(existing)) !== 'gone') process.exit(0);

const audit = makeAudit(path.join(HOME, 'audit.jsonl'));
const auth = new AuthStore(path.join(HOME, 'state.json'), { audit });
const settings = readSettings();
const startFromWatch = settings.startFromWatch === true;
// Stay up without an open session, so the watch always finds this computer (see service.mjs).
const alwaysOn = settings.alwaysOn === true;
// Off by default: alert text passes through the relay and Apple outside the end-to-end encryption.
const alertText = settings.alertText === true;
// On by default: no "finished" alert while the keyboard or mouse was used in the last minute.
const quietAtComputer = settings.quietAtComputer !== false;

/** True when someone used this computer's keyboard or mouse within the last minute (macOS only; false elsewhere). */
function atComputer() {
  if (process.platform !== 'darwin') return false;
  return new Promise((resolve) => {
    const child = spawn('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.on('error', () => resolve(false));
    child.on('close', () => {
      const ns = Number(/"HIDIdleTime" = (\d+)/.exec(out)?.[1]);
      resolve(Number.isFinite(ns) && ns / 1e9 < 60);
    });
    setTimeout(() => { child.kill(); resolve(false); }, 2000).unref();
  });
}
const dirsFile = path.join(HOME, 'dirs.json');

/**
 * Run the user's own Claude Code for one turn, exactly as typing `claude -p` in that folder would:
 * their login, their settings, their permission rules. The session reports back through this
 * plugin's hooks, so approvals reach the watch like any other session.
 *
 * The prompt goes in on stdin as one line of Claude Code's streaming input. That lets it be started
 * before its prompt exists (`text: null`, while the person is still talking to the watch) and be
 * handed the prompt with `send` once it does: it is up and waiting instead of starting then.
 */
function launchClaude({ sessionId, dir, text = null, resume, name = null }) {
  const bin = typeof settings.claude === 'string' && settings.claude ? settings.claude : 'claude';
  const flags = ['-p', resume ? '--resume' : '--session-id', sessionId, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
  // Named after its first message, so the session carries that name wherever it is listed later.
  if (!resume && text !== null && name) flags.push('--name', String(name).slice(0, 80));
  // For looking into a slow start: `"debug": true` in settings.json keeps Claude Code's own debug log of each run.
  if (settings.debug === true) {
    const dir = path.join(HOME, 'claude-debug');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    flags.push('--debug-file', path.join(dir, `${sessionId}-${Date.now()}.log`));
  }
  const spawnedAt = Date.now();
  let up = false;
  // Hooks in that session run `node`; make sure the one running this agent is found.
  const PATH = [path.dirname(fs.realpathSync(process.execPath)), process.env.PATH].filter(Boolean).join(path.delimiter);
  const opts = { cwd: dir, env: { ...process.env, PATH }, stdio: ['pipe', 'pipe', 'ignore'] };
  // Start it the way a terminal would, through the user's login shell: PATH and whatever their
  // shell profile sets up for Claude Code come from there, and this agent never has to see it.
  const quote = (v) => `'${String(v).replaceAll("'", `'\\''`)}'`;
  const child = process.platform === 'win32'
    ? spawn(bin, flags, { ...opts, shell: true })
    : spawn(process.env.SHELL || '/bin/sh', ['-l', '-i', '-c', `exec ${[bin, ...flags].map(quote).join(' ')}`], opts);
  const exited = new Promise((resolve) => {
    child.once('error', (err) => {
      log(`claude did not start: ${err.code ?? err.message}`);
      resolve({ code: -1 });
    });
    child.once('close', (code) => {
      if (code) log(`claude ended with code ${code} for session ${sessionId}`);
      resolve({ code, output });
    });
  });
  // The run reports its reply as a `result` line: kept as a fallback for when the Stop hook does
  // not arrive. One turn per run, so that line also means there is nothing more to send.
  let output = '';
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!up) {
        up = true;
        log(`Claude Code answered ${Date.now() - spawnedAt} ms after it was started (${sessionId})`);
      }
      if (!line.includes('"result"')) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type !== 'result') continue;
        output = String(msg.result ?? '').slice(-24_000);
        child.stdin.end();
      } catch {
        /* not a complete message */
      }
    }
  });
  child.stdin.on('error', () => {});
  const send = (prompt) => {
    child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`);
    log(`${resume ? 'resumed' : 'started'} session ${sessionId} from the watch`);
  };
  if (text === null) log(`Claude Code starting ahead of a voice message (${sessionId})`);
  else send(text);
  return { kill: () => child.kill('SIGTERM'), exited, send };
}

/**
 * Give a finished watch-started session to the Claude desktop app, with Claude Code's own
 * `claude --desktop --resume <id>`: the session then appears in the app's list. That command wants a
 * terminal, so it runs under `script`. macOS only; anywhere else the session stays in the background.
 */
const showInApp = settings.showInApp !== false && process.platform === 'darwin' && fs.existsSync('/Applications/Claude.app');
function handOver({ sessionId, dir }) {
  return new Promise((resolve) => {
    const bin = typeof settings.claude === 'string' && settings.claude ? settings.claude : 'claude';
    const quote = (v) => `'${String(v).replaceAll("'", `'\\''`)}'`;
    const cmd = `exec ${[bin, '--desktop', '--resume', sessionId].map(quote).join(' ')}`;
    let out = '';
    let child;
    try {
      child = spawn('/usr/bin/script', ['-q', '/dev/null', process.env.SHELL || '/bin/sh', '-l', '-i', '-c', cmd], {
        cwd: dir, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return resolve(false);
    }
    const timer = setTimeout(() => child.kill('SIGTERM'), 30_000);
    child.stdout.on('data', (c) => (out = (out + c).slice(-4000)));
    child.once('error', () => resolve(false));
    child.once('exit', () => {
      clearTimeout(timer);
      const ok = /Opening session/.test(out);
      log(ok ? `session ${sessionId} is now in the Claude app` : `the Claude app did not take session ${sessionId}`);
      resolve(ok);
    });
  });
}

// The session list is kept on disk (owner-only) so restarting the agent does not empty the watch.
const sessionsFile = path.join(HOME, 'sessions.json');
let saveTimer = null;
const saveSessions = () => {
  try {
    fs.writeFileSync(sessionsFile, JSON.stringify(manager.snapshot()), { mode: 0o600 });
  } catch (err) {
    log(`could not save sessions: ${err.code ?? err.message}`);
  }
};
const manager = new HookSessionManager({
  saved: readJson(sessionsFile),
  onChange: () => {
    saveTimer ??= setTimeout(() => {
      saveTimer = null;
      saveSessions();
    }, 500);
  },
  launcher: startFromWatch ? launchClaude : null,
  handover: startFromWatch && showInApp ? handOver : null,
  // Also folders from Claude Code's own history, so a new install has somewhere to start a session.
  dirs: mergeDirs(readJson(dirsFile), startFromWatch ? historyDirs() : {}),
  saveDirs: (dirs) => fs.writeFileSync(dirsFile, JSON.stringify(dirs), { mode: 0o600 }),
});
const relay = loadRelayCredentials(HOME);
const secret = crypto.randomBytes(24).toString('base64url');
let relayState = relay ? 'connecting' : 'not registered';
let lastBusy = Date.now();

const transport = relay
  ? makeTransport({ provider: 'relay', relay: { url: new URL('/v1/push', relay.url).href, bearer: `${relay.bridgeId}:${relay.secret}` } })
  : null;

// Voice messages: the watch records, a speech-to-text program on this computer turns the recording
// into text. Off until the owner sets one up (`voice on`); the audio never leaves this computer.
const voice = settings.voice && typeof settings.voice === 'object' ? settings.voice : null;
const transcribe = makeTranscriber(voice, {
  timeoutMs: 180_000,
  // Keeps the speech model loaded between messages (Whisper only; anything else runs as configured).
  helper: fileURLToPath(new URL('./speech-server.py', import.meta.url)),
  log,
  env: typeof voice?.path === 'string' ? { ...process.env, PATH: voice.path } : process.env,
});

const server = createServer({
  transcribe,
  auth,
  manager,
  log,
  audit,
  bridgeKey: loadBridgeKey(HOME),
  info: {
    authMode: 'none',
    // Asked for each time: at login the system may not know the computer's name yet.
    get name() {
      return computerName(settings.name, hostName());
    },
    quickReplies: cleanQuickReplies(settings.quickReplies),
    capabilities: { ...HookSessionManager.capabilities, start: startFromWatch, push: Boolean(transport) },
  },
  local: {
    secret,
    async handle(name, body, signal) {
      lastBusy = Date.now();
      if (name === 'hook') return manager.handleHook(body, { signal });
      if (name === 'wake') return { prompt: await manager.waitForPrompt(String(body.session_id ?? ''), { signal }) };
      if (name === 'status') {
        return { pid: process.pid, relay: relay?.url ?? null, relayState, sessions: manager.openCount(), devices: auth.listDevices(), startFromWatch, alwaysOn, alertText, quietAtComputer, voice: Boolean(transcribe) };
      }
      if (name === 'stop') {
        setTimeout(shutdown, 50);
        return { ok: true };
      }
      return {};
    },
  },
});

// Pushes carry no prompt or reply text: they pass through the relay and Apple.
const pusher = new Pusher({
  auth,
  transport,
  titleOf: (id) => manager.runs.get(id)?.title ?? 'Session',
  isActive: server.isDeviceActive,
  cursorOf: server.deviceCursor,
  redact: !alertText,
  atComputer: quietAtComputer ? atComputer : null,
  log,
});
manager.subscribe((ev) => void pusher.onEvent(ev).catch(() => {}));

function shutdown() {
  manager.stopPrepared();
  saveSessions();
  try {
    if (readJson(agentFile())?.pid === process.pid) fs.unlinkSync(agentFile());
  } catch {
    /* already gone */
  }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  fs.writeFileSync(agentFile(), JSON.stringify({ port, secret, pid: process.pid, startedAt: Date.now() }), { mode: 0o600 });
  log(`agent started on 127.0.0.1:${port}, relay ${relay?.url ?? 'not registered'}`);
  // Two sessions opening at once (after a restart) can each start an agent before either has
  // registered. The one whose registration was overwritten steps down: two agents with one
  // identity keep knocking each other off the relay, and the watch then shows no sessions.
  const stepDownIfReplaced = () => {
    const owner = readJson(agentFile());
    if (!owner?.pid || owner.pid === process.pid) return;
    try {
      process.kill(owner.pid, 0);
    } catch {
      return; // the registered agent is gone; keep running
    }
    log(`another agent (pid ${owner.pid}) is registered, exiting`);
    process.exit(0);
  };
  setTimeout(stepDownIfReplaced, 1500).unref();
  setInterval(stepDownIfReplaced, 30_000).unref();
  if (relay) {
    connectRelay({
      creds: relay,
      localPort: () => port,
      log: (m) => {
        relayState = m === 'relay connected' ? 'connected' : relayState;
        log(m);
      },
    });
  }
  setInterval(() => {
    // With always-on or start-from-watch, the agent has to be there when the watch asks.
    if (alwaysOn || startFromWatch || manager.openCount() > 0 || manager.permissions.size > 0) lastBusy = Date.now();
    else if (Date.now() - lastBusy > IDLE_EXIT_MS) {
      log('no open sessions, exiting');
      shutdown();
    }
  }, 15_000).unref();
});
