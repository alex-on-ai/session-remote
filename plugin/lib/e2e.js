// End-to-end encryption between a paired device and this bridge, so a relay in the middle
// only ever sees ciphertext. X25519 key agreement, HKDF-SHA256, AES-256-GCM.
// Wire format of a sealed value: base64(nonce[12] | ciphertext | tag[16]) (CryptoKit's `combined`).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const INFO = Buffer.from('claude-watch e2e v1');
const b64u = (buf) => Buffer.from(buf).toString('base64url');

export function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const jwk = privateKey.export({ format: 'jwk' });
  return { publicKey: publicKey.export({ format: 'jwk' }).x, privateKey: jwk.d };
}

/** Load the bridge's long-term key pair, creating it on first use. */
export function loadBridgeKey(home) {
  const file = path.join(home, 'bridge-key.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    const pair = generateKeyPair();
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(pair), { mode: 0o600 });
    return pair;
  }
}

/** @param {{publicKey: string, privateKey: string}} mine @param {string} peerPublic base64url raw key */
export function deriveKey(mine, peerPublic) {
  if (typeof peerPublic !== 'string' || Buffer.from(peerPublic, 'base64url').length !== 32) {
    throw new Error('bad public key');
  }
  const priv = crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', x: mine.publicKey, d: mine.privateKey }, format: 'jwk' });
  const pub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: peerPublic }, format: 'jwk' });
  const shared = crypto.diffieHellman({ privateKey: priv, publicKey: pub });
  return Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.alloc(0), INFO, 32));
}

export function seal(key, value, aad = '') {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return Buffer.concat([nonce, ct, c.getAuthTag()]).toString('base64');
}

export function open(key, sealed, aad = '') {
  const buf = Buffer.from(String(sealed), 'base64');
  if (buf.length < 28) throw new Error('bad ciphertext');
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(buf.subarray(buf.length - 16));
  return JSON.parse(Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString('utf8'));
}

/** Six digits both sides can show after pairing; equal digits mean nobody sat in the middle. */
export function fingerprint(pubA, pubB) {
  const h = crypto.createHash('sha256').update([pubA, pubB].sort().join('|')).digest();
  return String(h.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

export { b64u };
