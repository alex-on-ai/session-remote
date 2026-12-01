// HTTP API. Every route except /healthz and /v1/pair requires `Authorization: Bearer <token>`.
import http from 'node:http';
import { HttpError } from './core.js';
import { API_VERSION, BRIDGE_VERSION } from './version.js';
import { deriveKey, fingerprint, open, seal } from './e2e.js';

// Room for a voice message (about a minute of speech) inside the encrypted envelope.
const MAX_BODY = 512 * 1024;
const MAX_WAIT_MS = 50_000;

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'body_too_large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(v && typeof v === 'object' ? v : {});
      } catch {
        reject(new HttpError(400, 'invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * @param {{auth: import('./auth.js').AuthStore, manager: import('./sessions.js').SessionManager, log?: Function}} deps
 */
/**
 * `local`: optional loopback-only routes under /local/ (used by the plugin's hook processes),
 * guarded by a secret that only processes of this user can read. They are unreachable through the
 * relay, which forwards /v1/pair and /v1/e2e only, and the encrypted envelope only admits /v1/ paths.
 */
export function createServer({ auth, manager, log = () => {}, audit = () => {}, info = {}, bridgeKey = null, local = null, transcribe = null }) {
  const keyCache = new Map();
  const deviceKey = (deviceId) => {
    if (!bridgeKey) return null;
    if (!keyCache.has(deviceId)) {
      const pub = auth.devicePublicKey(deviceId);
      if (!pub) return null;
      keyCache.set(deviceId, deriveKey(bridgeKey, pub));
    }
    return keyCache.get(deviceId);
  };

  // Devices with the app open right now (they are polling), so push can skip them.
  const lastSeen = new Map();
  const isActive = (deviceId) => Date.now() - (lastSeen.get(deviceId) ?? 0) < 35_000;
  // The newest event each device has confirmed: a poll asks for what comes after the last one it
  // received. A watch that fell asleep mid-poll stops confirming, and push uses that to tell.
  const confirmed = new Map();

  // Global brake on unauthenticated traffic (pairing guesses, bad tokens).
  const failures = [];
  const throttled = () => {
    const cutoff = Date.now() - 60_000;
    while (failures.length && failures[0] < cutoff) failures.shift();
    return failures.length >= 20;
  };

  async function route(req, res) {
    const url = new URL(req.url, 'http://bridge');
    const parts = url.pathname.split('/').filter(Boolean);
    const method = req.method;

    if (method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true });

    if (url.pathname.startsWith('/local/')) {
      const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
      if (!local || !loopback || req.headers['x-local-secret'] !== local.secret) throw new HttpError(404, 'not_found');
      const ctl = new AbortController();
      res.on('close', () => ctl.abort());
      const out = await local.handle(url.pathname.slice('/local/'.length), method === 'POST' ? await readJson(req) : {}, ctl.signal);
      if (!res.writableEnded && !res.destroyed) send(res, 200, out ?? {});
      return;
    }

    if (throttled()) throw new HttpError(429, 'slow_down');

    if (method === 'POST' && url.pathname === '/v1/pair') {
      const body = await readJson(req);
      // A device that sends a public key gets its token back encrypted (required through a relay).
      let key = null;
      if (body.publicKey !== undefined) {
        if (!bridgeKey) throw new HttpError(400, 'encryption_unavailable');
        try {
          key = deriveKey(bridgeKey, body.publicKey);
        } catch {
          throw new HttpError(400, 'invalid_public_key');
        }
      }
      const r = auth.redeem(String(body.code ?? ''), body.name, key ? { publicKey: body.publicKey } : {});
      if (r.error) {
        failures.push(Date.now());
        throw new HttpError(r.status, r.error);
      }
      if (key) {
        const check = fingerprint(bridgeKey.publicKey, body.publicKey);
        log(`paired device ${r.deviceId} (encrypted), verification code ${check}`);
        return send(res, 200, {
          deviceId: r.deviceId,
          apiVersion: API_VERSION,
          bridgePublicKey: bridgeKey.publicKey,
          sealed: seal(key, { token: r.token }, r.deviceId),
        });
      }
      log(`paired device ${r.deviceId}`);
      return send(res, 200, { token: r.token, deviceId: r.deviceId, apiVersion: API_VERSION });
    }

    // Encrypted envelope: the inner request is replayed against this server over loopback.
    if (method === 'POST' && url.pathname === '/v1/e2e') {
      const body = await readJson(req);
      const key = typeof body.d === 'string' ? deviceKey(body.d) : null;
      let inner;
      try {
        inner = open(key, body.c, body.d);
      } catch {
        failures.push(Date.now());
        throw new HttpError(401, 'unauthorized');
      }
      if (!key || auth.verify(inner.token)?.id !== body.d || Math.abs(Date.now() - Number(inner.t)) > 5 * 60_000) {
        failures.push(Date.now());
        throw new HttpError(401, 'unauthorized');
      }
      if (typeof inner.path !== 'string' || !inner.path.startsWith('/v1/') || inner.path.startsWith('/v1/e2e') || inner.path.startsWith('/v1/stream')) {
        throw new HttpError(400, 'bad_inner_path');
      }
      const { port } = server.address();
      const ctl = new AbortController();
      res.on('close', () => ctl.abort());
      const r = await fetch(`http://127.0.0.1:${port}${inner.path}`, {
        method: inner.method ?? 'GET',
        headers: { authorization: `Bearer ${inner.token}`, 'content-type': 'application/json' },
        body: inner.body === undefined || inner.body === null ? undefined : JSON.stringify(inner.body),
        signal: ctl.signal,
      }).catch(() => null);
      if (!r) return res.destroyed ? undefined : send(res, 502, { error: 'internal_error' });
      const payload = await r.json().catch(() => ({}));
      return send(res, 200, { c: seal(key, { status: r.status, body: payload }, body.d) });
    }

    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const device = auth.verify(token);
    if (!device) {
      failures.push(Date.now());
      throw new HttpError(401, 'unauthorized');
    }
    lastSeen.set(device.id, Date.now());

    if (parts[0] !== 'v1') throw new HttpError(404, 'not_found');
    const [, resource, id, action] = parts;
    const num = (k, d) => {
      const n = Number(url.searchParams.get(k));
      return Number.isFinite(n) && url.searchParams.has(k) ? n : d;
    };
    const longPoll = async (sessionId) => {
      const ctl = new AbortController();
      const asked = num('after', 0);
      if (asked <= manager.seq) confirmed.set(device.id, Math.max(confirmed.get(device.id) ?? 0, asked));
      const beat = setInterval(() => lastSeen.set(device.id, Date.now()), 10_000);
      res.on('close', () => {
        clearInterval(beat);
        ctl.abort();
      });
      const out = await manager.waitEvents({
        after: num('after', 0),
        sessionId,
        waitMs: Math.min(num('wait', 0) * 1000, MAX_WAIT_MS),
        signal: ctl.signal,
      });
      if (!res.writableEnded && !res.destroyed) send(res, 200, out);
    };

    if (resource === 'info' && method === 'GET') {
      return send(res, 200, {
        bridgeVersion: BRIDGE_VERSION,
        apiVersion: API_VERSION,
        device,
        capabilities: { prompt: true, start: true, fork: true, questions: true, interrupt: true, history: true, push: false, voice: Boolean(transcribe), ...info.capabilities },
        // Shown on the watch: which computer this is, and the owner's one-tap replies.
        ...(info.name ? { name: info.name } : {}),
        ...(Array.isArray(info.quickReplies) ? { quickReplies: info.quickReplies } : {}),
        authMode: info.authMode ?? 'subscription',
      });
    }

    if (resource === 'transcribe' && method === 'POST') {
      if (!transcribe) throw new HttpError(501, 'not_supported');
      const body = await readJson(req);
      if (typeof body.audio !== 'string' || !body.audio || body.audio.length > 280_000 || !/^[A-Za-z0-9+/=]+$/.test(body.audio)) {
        throw new HttpError(400, 'invalid_audio');
      }
      return send(res, 200, { text: await transcribe(Buffer.from(body.audio, 'base64')) });
    }

    // A recording has begun on the watch: load the speech model, and when it is for a new session,
    // start Claude Code in that folder, so both are ready when the words arrive.
    if (resource === 'prepare' && method === 'POST') {
      const body = await readJson(req);
      transcribe?.warm?.();
      let prepared = false;
      if (typeof body.dir === 'string' && typeof manager.prepare === 'function') {
        prepared = await manager.prepare({ dir: body.dir }).then((r) => r.prepared === true, () => false);
      }
      return send(res, 200, { ok: true, prepared });
    }

    if (resource === 'device') {
      if (!id && method === 'DELETE') {
        auth.revoke(device.id);
        return send(res, 200, { ok: true });
      }
      if (id === 'push' && method === 'PUT') {
        const body = await readJson(req);
        if (typeof body.token !== 'string' || !/^[0-9a-fA-F]{32,200}$/.test(body.token)) throw new HttpError(400, 'invalid_push_token');
        auth.setPush(device.id, { token: body.token, environment: body.environment });
        return send(res, 200, { ok: true });
      }
      if (id === 'push' && method === 'DELETE') {
        auth.setPush(device.id, null);
        return send(res, 200, { ok: true });
      }
    }

    if (resource === 'projects' && method === 'GET' && !id) {
      return send(res, 200, { projects: await manager.listProjects() });
    }

    if (resource === 'sessions') {
      if (!id && method === 'GET') {
        const dir = url.searchParams.get('dir') || undefined;
        return send(res, 200, { sessions: await manager.listSessions({ dir, limit: num('limit', 50) }) });
      }
      if (!id && method === 'POST') {
        const body = await readJson(req);
        return send(res, 202, await manager.start({ dir: body.dir, prompt: body.prompt }));
      }
      if (id && !action && method === 'GET') return send(res, 200, await manager.getSession(id));
      if (id && action === 'prompt' && method === 'POST') {
        const body = await readJson(req);
        return send(res, 202, await manager.prompt(id, { text: body.text, fork: body.fork === true, force: body.force === true }));
      }
      if (id && action === 'interrupt' && method === 'POST') return send(res, 200, await manager.interrupt(id));
      if (id && action === 'events' && method === 'GET') return longPoll(id);
    }

    if (resource === 'events' && method === 'GET') return longPoll(undefined);

    if (resource === 'stream' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      for (const ev of (await manager.waitEvents({ after: num('after', manager.seq) })).events) {
        res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      }
      const off = manager.subscribe((ev) => res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
      const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
      res.on('close', () => {
        off();
        clearInterval(ping);
      });
      return;
    }

    if (resource === 'permissions') {
      if (!id && method === 'GET') return send(res, 200, { permissions: manager.pendingPermissions() });
      if (id && method === 'POST') {
        const body = await readJson(req);
        const tool = manager.permissions.get(id)?.tool;
        const out = manager.answerPermission(id, body);
        audit('permission_answered', { deviceId: device.id, permissionId: id, tool, decision: body.decision });
        return send(res, 200, out);
      }
    }

    throw new HttpError(404, 'not_found');
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      if (res.headersSent) return res.end();
      if (err instanceof HttpError) return send(res, err.status, { error: err.code, ...err.extra });
      log('error', err?.stack ?? String(err));
      send(res, 500, { error: 'internal_error' });
    });
  });
  server.requestTimeout = 0; // long-polls and SSE outlive the default
  server.isDeviceActive = isActive;
  server.deviceCursor = (deviceId) => confirmed.get(deviceId) ?? 0;
  return server;
}
