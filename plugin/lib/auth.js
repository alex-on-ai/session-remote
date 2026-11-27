// Pairing codes and per-device bearer tokens. Only hashes are stored on disk.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PAIR_TTL_MS = 10 * 60 * 1000;
const MAX_PAIR_ATTEMPTS = 5;
const SEEN_WRITE_INTERVAL_MS = 60 * 60 * 1000;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const safeEqual = (a, b) =>
  a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class AuthStore {
  /**
   * @param {string} file state file path
   * @param {{now?: () => number, tokenTtlMs?: number, audit?: (event: string, data?: object) => void}} [opts]
   */
  constructor(file, opts = {}) {
    if (typeof opts === 'function') opts = { now: opts };
    this.file = file;
    this.now = opts.now ?? Date.now;
    this.tokenTtlMs = opts.tokenTtlMs ?? 0;
    this.audit = opts.audit ?? (() => {});
  }

  #read() {
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      // v0.1 state had tokens without ids.
      s.tokens = (s.tokens ?? []).map((t) => ({ id: t.id ?? t.hash.slice(0, 8), ...t }));
      return s;
    } catch {
      return { tokens: [], pairing: null };
    }
  }

  #write(state) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** Create a one-time 6-digit pairing code (replaces any previous one). */
  createPairingCode(digits = 6) {
    const code = String(crypto.randomInt(0, 10 ** digits)).padStart(digits, '0');
    const state = this.#read();
    state.pairing = { hash: sha(code), expiresAt: this.now() + PAIR_TTL_MS, attempts: 0 };
    this.#write(state);
    return { code, expiresAt: state.pairing.expiresAt };
  }

  /**
   * Exchange a pairing code for a bearer token.
   * @returns {{token: string, deviceId: string} | {error: string, status: number}}
   */
  redeem(code, name = 'watch', { publicKey } = {}) {
    const state = this.#read();
    const p = state.pairing;
    if (!p || this.now() > p.expiresAt) {
      return { error: 'no_active_pairing_code', status: 401 };
    }
    if (p.attempts >= MAX_PAIR_ATTEMPTS) {
      state.pairing = null;
      this.#write(state);
      return { error: 'too_many_attempts', status: 429 };
    }
    if (typeof code !== 'string' || !safeEqual(sha(code), p.hash)) {
      p.attempts += 1;
      if (p.attempts >= MAX_PAIR_ATTEMPTS) state.pairing = null;
      this.#write(state);
      this.audit('pair_failed');
      return { error: 'invalid_code', status: 401 };
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const deviceId = crypto.randomBytes(6).toString('hex');
    state.pairing = null;
    state.tokens.push({
      id: deviceId,
      hash: sha(token),
      name: String(name).slice(0, 60),
      createdAt: this.now(),
      lastSeenAt: this.now(),
      ...(publicKey ? { publicKey } : {}),
    });
    this.#write(state);
    this.audit('paired', { deviceId, name: String(name).slice(0, 60) });
    return { token, deviceId };
  }

  /** @returns {{id: string, name: string} | null} the device this token belongs to */
  verify(token) {
    if (typeof token !== 'string' || token.length < 20) return null;
    const h = sha(token);
    const state = this.#read();
    const t = state.tokens.find((x) => safeEqual(x.hash, h));
    if (!t) return null;
    if (this.tokenTtlMs && this.now() - t.createdAt > this.tokenTtlMs) return null;
    if (this.now() - (t.lastSeenAt ?? 0) > SEEN_WRITE_INTERVAL_MS) {
      t.lastSeenAt = this.now();
      this.#write(state);
    }
    return { id: t.id, name: t.name };
  }

  /** Public key a device supplied at pairing (for end-to-end encryption), if any. */
  devicePublicKey(deviceId) {
    return this.#read().tokens.find((t) => t.id === deviceId)?.publicKey ?? null;
  }

  listDevices() {
    return this.#read().tokens.map(({ hash, push, publicKey, ...pub }) => ({ ...pub, encrypted: Boolean(publicKey), push: push ? push.environment : null }));
  }

  revoke(deviceId) {
    const state = this.#read();
    const before = state.tokens.length;
    state.tokens = state.tokens.filter((t) => t.id !== deviceId);
    this.#write(state);
    if (state.tokens.length !== before) this.audit('revoked', { deviceId });
    return state.tokens.length !== before;
  }

  revokeAll() {
    this.#write({ tokens: [], pairing: null });
    this.audit('revoked_all');
  }

  /** Remember (or clear, with null) the push token of a device. */
  setPush(deviceId, push) {
    const state = this.#read();
    const t = state.tokens.find((x) => x.id === deviceId);
    if (!t) return false;
    if (push) t.push = { token: String(push.token).slice(0, 200), environment: push.environment === 'production' ? 'production' : 'sandbox' };
    else delete t.push;
    this.#write(state);
    return true;
  }

  pushTargets() {
    return this.#read().tokens.filter((t) => t.push).map((t) => ({ deviceId: t.id, ...t.push }));
  }

  deviceCount() {
    return this.#read().tokens.length;
  }
}
