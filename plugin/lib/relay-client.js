// Outbound connection to a relay, so the watch can reach this bridge without the user
// opening a port or running a tunnel. The relay forwards two routes only, and everything
// after pairing travels inside the end-to-end encrypted envelope (/v1/e2e).
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED = new Set(['POST /v1/pair', 'POST /v1/e2e']);

export function loadRelayCredentials(home) {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, 'relay.json'), 'utf8'));
  } catch {
    return null;
  }
}

export function saveRelayCredentials(home, creds) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, 'relay.json'), JSON.stringify(creds, null, 2), { mode: 0o600 });
}

const authHeader = (creds) => ({ authorization: `Bearer ${creds.bridgeId}:${creds.secret}` });

/** fetch that retries when the edge in front of the relay says the origin is unreachable (never reached the relay). */
async function edgeFetch(url, init, tries = 3) {
  for (let i = 1; ; i++) {
    const res = await fetch(url, init);
    if (res.status !== 530 || i >= tries) return res;
    await new Promise((r) => setTimeout(r, 1000 * i));
  }
}

/** Register this bridge with a relay. Returns {url, bridgeId, secret}. */
export async function registerWithRelay(url, registrationKey) {
  const res = await edgeFetch(new URL('/v1/bridges', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(registrationKey ? { 'x-registration-key': registrationKey } : {}) },
    body: '{}',
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `relay answered ${res.status}`);
  return { url, bridgeId: body.bridgeId, secret: body.secret };
}

/** Tell the relay which bridge a fresh pairing code belongs to. */
export async function announceCode(creds, code) {
  const res = await edgeFetch(new URL('/v1/codes', creds.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeader(creds) },
    body: JSON.stringify({ code }),
  });
  if (!res.ok) throw new Error(`relay refused the pairing code (${res.status})`);
}

/**
 * Keep a WebSocket to the relay open and answer forwarded requests from the local server.
 * @param {{creds: object, localPort: () => number, log?: Function, WebSocketImpl?: typeof WebSocket}} opts
 */
export function connectRelay({ creds, localPort, log = () => {}, WebSocketImpl = globalThis.WebSocket, pingMs = 20_000, deadMs = 50_000 }) {
  let ws = null;
  let stopped = false;
  let delay = 1000;
  let timer = null;
  let lastHeard = 0;
  let lastTick = Date.now();
  let answersPings = false;

  const retry = (after = delay) => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      open();
    }, after);
    timer.unref?.();
    delay = Math.min(delay * 2, 30_000);
  };

  /** Give up on a connection that has gone quiet and dial again at once. */
  const redial = (why) => {
    log(`relay connection ${why}, reconnecting`);
    const old = ws;
    ws = null;
    try {
      old?.close();
    } catch {
      /* already gone */
    }
    delay = 1000;
    retry(200);
  };

  const open = () => {
    if (stopped) return;
    const url = new URL('/v1/connect', creds.url);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const sock = new WebSocketImpl(url);
    ws = sock;
    lastHeard = Date.now();
    sock.addEventListener('open', () => {
      sock.send(JSON.stringify({ type: 'hello', bridgeId: creds.bridgeId, secret: creds.secret }));
    });
    sock.addEventListener('message', async (m) => {
      if (ws !== sock) return;
      lastHeard = Date.now();
      let msg;
      try {
        msg = JSON.parse(typeof m.data === 'string' ? m.data : Buffer.from(m.data).toString('utf8'));
      } catch {
        return;
      }
      if (msg.type === 'ready') {
        delay = 1000;
        log('relay connected');
        return;
      }
      if (msg.type === 'pong') {
        answersPings = true;
        return;
      }
      if (msg.type !== 'req') return;
      const reply = (status, body) => sock.readyState === 1 && sock.send(JSON.stringify({ type: 'res', id: msg.id, status, body }));
      if (!ALLOWED.has(`${msg.method} ${msg.path}`)) return reply(404, { error: 'not_found' });
      try {
        const r = await fetch(`http://127.0.0.1:${localPort()}${msg.path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(msg.body ?? {}),
        });
        reply(r.status, await r.json().catch(() => ({})));
      } catch {
        reply(502, { error: 'bridge_error' });
      }
    });
    const lost = () => {
      if (ws === sock) retry();
    };
    sock.addEventListener('close', lost);
    sock.addEventListener('error', lost);
  };
  open();

  // A connection can die without either end hearing about it (the lid was closed, the network
  // changed): the relay then still believes this computer is there and the watch waits for nothing.
  // So ask the relay regularly, and dial again when it stops answering or the computer just woke up.
  const beat = setInterval(() => {
    const now = Date.now();
    const slept = now - lastTick > pingMs * 3;
    lastTick = now;
    if (stopped || !ws) return;
    if (slept) return redial('slept through its check');
    if (answersPings && now - lastHeard > deadMs) return redial('went quiet');
    if (ws.readyState === 1) {
      try {
        ws.send(JSON.stringify({ type: 'ping' }));
      } catch {
        /* the close handler takes it from here */
      }
    }
  }, pingMs);
  beat.unref?.();

  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(beat);
      ws?.close();
    },
  };
}

export { authHeader };
