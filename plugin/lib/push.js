// Push notifications for "needs approval" and "finished".
// Providers:
//   none  - disabled (the watch falls back to local notifications while it is running)
//   apns  - this bridge talks to Apple directly with your own .p8 key (personal / self-hosted)
//   relay - this bridge posts to a relay that holds the APNs key (how a distributed app must work,
//           because an APNs key cannot ship to users' machines)
import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** Build the notification for an event, or null when the event is not push-worthy. */
export function notificationFor(event, title, { redact = false } = {}) {
  if (event.type === 'permission' && event.permission) {
    const p = event.permission;
    return {
      kind: 'approval',
      collapseId: `perm-${p.id}`,
      aps: {
        alert: {
          title: p.outward ? 'Approve sending?' : 'Approval needed',
          subtitle: redact ? undefined : clip(title, 60),
          body: redact ? 'Open the app to review.' : clip([p.title, p.detail].filter(Boolean).join('\n'), 300),
        },
        sound: 'default',
        category: p.kind === 'question' ? undefined : 'APPROVAL',
        'thread-id': event.sessionId,
        'interruption-level': 'time-sensitive',
      },
      permissionID: p.id,
      sessionID: event.sessionId,
    };
  }
  if (event.type === 'reply') {
    return {
      kind: 'finished',
      collapseId: `done-${event.sessionId}`,
      aps: {
        alert: {
          title: redact ? 'Session finished' : clip(title, 60),
          body: redact ? 'Open the app to read the reply.' : clip(event.summary ?? '', 300),
        },
        sound: 'default',
        // The watch offers one-tap answers on this alert.
        category: 'REPLY',
        'thread-id': event.sessionId,
      },
      sessionID: event.sessionId,
    };
  }
  return null;
}

/** ES256 provider token for APNs (valid up to 1 hour; reused for 40 minutes). */
export function apnsJwt({ keyPem, keyId, teamId, now = Date.now() }) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = `${b64({ alg: 'ES256', kid: keyId })}.${b64({ iss: teamId, iat: Math.floor(now / 1000) })}`;
  const sig = crypto.sign('sha256', Buffer.from(head), { key: keyPem, dsaEncoding: 'ieee-p1363' });
  return `${head}.${sig.toString('base64url')}`;
}

function apnsTransport(cfg) {
  const keyPem = fs.readFileSync(cfg.keyFile, 'utf8');
  let jwt = null;
  let jwtAt = 0;
  return async function send(target, n) {
    if (!jwt || Date.now() - jwtAt > 40 * 60 * 1000) {
      jwt = apnsJwt({ keyPem, keyId: cfg.keyId, teamId: cfg.teamId });
      jwtAt = Date.now();
    }
    const origin = cfg.origin ?? `https://${target.environment === 'production' ? 'api.push.apple.com' : 'api.sandbox.push.apple.com'}`;
    const { kind, collapseId, ...payload } = n;
    const body = JSON.stringify(payload);
    return new Promise((resolve) => {
      const client = http2.connect(origin);
      client.on('error', () => resolve({ ok: false, status: 0 }));
      const req = client.request({
        ':method': 'POST',
        ':path': `/3/device/${target.token}`,
        authorization: `bearer ${jwt}`,
        'apns-topic': cfg.topic,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-collapse-id': collapseId,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      });
      let status = 0;
      req.on('response', (h) => (status = Number(h[':status'])));
      let reply = '';
      req.on('data', (c) => (reply += c));
      req.on('end', () => {
        client.close();
        let reason;
        try {
          reason = JSON.parse(reply).reason;
        } catch {
          /* success has no body */
        }
        resolve({ ok: status === 200, status, gone: status === 410, ...(reason ? { reason } : {}) });
      });
      req.on('error', () => resolve({ ok: false, status: 0 }));
      req.setTimeout(10_000, () => req.close());
      req.end(body);
    });
  };
}

function relayTransport(cfg) {
  const key = cfg.bearer ?? (cfg.keyFile ? fs.readFileSync(cfg.keyFile, 'utf8').trim() : '');
  return async function send(target, n) {
    try {
      const res = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ deviceToken: target.token, environment: target.environment, notification: n }),
        signal: AbortSignal.timeout(10_000),
      });
      const reason = (await res.json().catch(() => ({}))).reason;
      return { ok: res.ok, status: res.status, gone: res.status === 410, ...(reason ? { reason } : {}) };
    } catch {
      return { ok: false, status: 0 };
    }
  };
}

export function makeTransport(push = {}) {
  if (push.provider === 'apns') return apnsTransport(push.apns);
  if (push.provider === 'relay') return relayTransport(push.relay);
  return null;
}

export class Pusher {
  /**
   * @param {{auth: import('./auth.js').AuthStore, transport: Function | null, titleOf: (sessionId: string) => string,
   *          isActive?: (deviceId: string) => boolean, redact?: boolean,
   *          atComputer?: (() => boolean | Promise<boolean>) | null, log?: Function,
   *          cursorOf?: null | ((deviceId: string) => number), confirmMs?: number}} deps
   */
  constructor({ auth, transport, titleOf, isActive = () => false, redact = false, atComputer = null, log = () => {}, cursorOf = null, confirmMs = 6000 }) {
    Object.assign(this, { auth, transport, titleOf, isActive, redact, atComputer, log, cursorOf, confirmMs });
  }

  /**
   * An open poll does not prove the watch is awake: it suspends the app when the wrist drops and the
   * poll stays open on this side. A watch that is awake asks for the next events right after getting
   * one, so no such request within a few seconds means the event did not arrive.
   */
  async #received(deviceId, seq) {
    if (!this.cursorOf || !(seq > 0)) return true;
    const until = Date.now() + this.confirmMs;
    while (Date.now() < until) {
      if (this.cursorOf(deviceId) >= seq) return true;
      await new Promise((r) => setTimeout(r, 200));
    }
    return this.cursorOf(deviceId) >= seq;
  }

  get enabled() {
    return Boolean(this.transport);
  }

  /** Called for every bridge event. Devices that have the app open and confirm the event are skipped. */
  async onEvent(event) {
    if (!this.transport) return 0;
    const n = notificationFor(event, this.titleOf(event.sessionId), { redact: this.redact });
    if (!n) return 0;
    // Someone typing at the computer can see the reply there. Approval requests always go out, and so
    // does the answer to a turn that was asked for from the watch.
    if (n.kind === 'finished' && !event.remote && this.atComputer && (await this.atComputer())) return 0;
    const results = await Promise.all(this.auth.pushTargets().map(async (target) => {
      if (this.isActive(target.deviceId) && (await this.#received(target.deviceId, event.seq))) return 0;
      const r = await this.transport(target, n);
      if (r.ok) return 1;
      if (r.gone) this.auth.setPush(target.deviceId, null);
      else this.log(`push failed (${r.status}${r.reason ? ' ' + r.reason : ''}) for device ${target.deviceId}`);
      return 0;
    }));
    return results.reduce((a, b) => a + b, 0);
  }
}
