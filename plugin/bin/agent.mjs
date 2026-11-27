#!/usr/bin/env node
// The plugin's background agent: one per computer, started by the first hook that needs it and
// gone a few minutes after the last session closes. It keeps the list of open sessions, holds
// approval requests until the watch (or the keyboard) answers, and keeps the outbound connection
// to the relay. It never starts Claude Code and never reads Claude credentials.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AuthStore } from '../lib/auth.js';
import { makeAudit } from '../lib/audit.js';
import { loadBridgeKey } from '../lib/e2e.js';
import { HookSessionManager } from '../lib/hook-sessions.js';
import { Pusher, makeTransport } from '../lib/push.js';
import { connectRelay, loadRelayCredentials } from '../lib/relay-client.js';
import { createServer } from '../lib/server.js';
import { HOME, agentFile, readJson } from './common.mjs';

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
if (existing?.pid && existing.pid !== process.pid) {
  try {
    process.kill(existing.pid, 0);
    const ok = await fetch(`http://127.0.0.1:${existing.port}/healthz`, { signal: AbortSignal.timeout(500) }).then((r) => r.ok, () => false);
    if (ok) process.exit(0);
  } catch {
    /* stale file */
  }
}

const audit = makeAudit(path.join(HOME, 'audit.jsonl'));
const auth = new AuthStore(path.join(HOME, 'state.json'), { audit });
const manager = new HookSessionManager();
const relay = loadRelayCredentials(HOME);
const secret = crypto.randomBytes(24).toString('base64url');
let relayState = relay ? 'connecting' : 'not registered';
let lastBusy = Date.now();

const transport = relay
  ? makeTransport({ provider: 'relay', relay: { url: new URL('/v1/push', relay.url).href, bearer: `${relay.bridgeId}:${relay.secret}` } })
  : null;

const server = createServer({
  auth,
  manager,
  log,
  audit,
  bridgeKey: loadBridgeKey(HOME),
  info: { authMode: 'none', capabilities: { ...HookSessionManager.capabilities, push: Boolean(transport) } },
  local: {
    secret,
    async handle(name, body, signal) {
      lastBusy = Date.now();
      if (name === 'hook') return manager.handleHook(body, { signal });
      if (name === 'wake') return { prompt: await manager.waitForPrompt(String(body.session_id ?? ''), { signal }) };
      if (name === 'status') {
        return { pid: process.pid, relay: relay?.url ?? null, relayState, sessions: manager.openCount(), devices: auth.listDevices() };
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
  redact: true,
  log,
});
manager.subscribe((ev) => void pusher.onEvent(ev).catch(() => {}));

function shutdown() {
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
    if (manager.openCount() > 0 || manager.permissions.size > 0) lastBusy = Date.now();
    else if (Date.now() - lastBusy > IDLE_EXIT_MS) {
      log('no open sessions, exiting');
      shutdown();
    }
  }, 15_000).unref();
});
