// Encrypted connection to the server (see server/secureChannel.js).
// X25519 key agreement, HKDF-SHA256, AES-256-GCM. Pure JavaScript (@noble), so it also works where the browser's
// own crypto.subtle is not available (a site opened over plain http on the office network).
import { x25519 } from '@noble/curves/ed25519';
import { gcm } from '@noble/ciphers/aes';
import { randomBytes } from '@noble/ciphers/webcrypto';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';

const INFO = '2cqr-api-v1';
const enc = new TextEncoder();
const dec = new TextDecoder();

function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

class ChannelError extends Error {}

let channel = null; // Promise<{ id, kOut, kIn, seq }>

async function handshake() {
  const priv = x25519.utils.randomPrivateKey();
  const pub = x25519.getPublicKey(priv);
  const res = await fetch('/api/secure/hello', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pub: toB64(pub) }), credentials: 'omit',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) throw Object.assign(new Error(data.error || 'Could not open a secure connection to the server.'), { status: res.status, data });
  const serverPub = fromB64(data.pub);
  if (serverPub.length !== 32) throw new Error('Could not open a secure connection to the server.');
  const secret = x25519.getSharedSecret(priv, serverPub);
  priv.fill(0);
  const salt = fromB64(data.salt);
  const key = (dir) => hkdf(sha256, secret, salt, enc.encode(`${INFO}|${dir}|${data.id}`), 32);
  const ch = { id: data.id, kOut: key('c2s'), kIn: key('s2c'), seq: 0 };
  secret.fill(0);
  return ch;
}

function getChannel(fresh = false) {
  if (fresh || !channel) {
    channel = handshake();
    channel.catch(() => { channel = null; });
  }
  return channel;
}

async function sendOnce(inner) {
  const ch = await getChannel();
  const n = ++ch.seq;
  const iv = randomBytes(12);
  const d = gcm(ch.kOut, iv, enc.encode(`${INFO}|req|${ch.id}|${n}`)).encrypt(enc.encode(JSON.stringify(inner)));
  const res = await fetch('/api/secure', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'omit',
    body: JSON.stringify({ c: ch.id, n, iv: toB64(iv), d: toB64(d) }),
  });
  const outer = await res.json().catch(() => ({}));
  if (res.status === 409 && outer.code === 'CHANNEL') { if (channel && (await channel.catch(() => null)) === ch) channel = null; throw new ChannelError(); }
  if (!res.ok) return { s: res.status, j: outer }; // refused before it was read (too large, rate limit, ...)
  let plain;
  try {
    plain = gcm(ch.kIn, fromB64(outer.iv), enc.encode(`${INFO}|res|${ch.id}|${n}`)).decrypt(fromB64(outer.d));
  } catch {
    // The answer was changed on the way, or is not for this request
    throw Object.assign(new Error('The answer from the server could not be verified. Try again.'), { data: {}, network: true });
  }
  return JSON.parse(dec.decode(plain));
}

/**
 * One API call through the encrypted channel.
 * Returns { s: status, j: JSON } or, for a file (an image), { s, t: type, b64 }.
 * A channel the server no longer knows (restart, expired) is replaced once; the request was not run, so retrying is safe.
 */
export async function secureCall(method, url, body, token) {
  const inner = { m: method, u: `/api${url}`, ...(token ? { a: token } : {}), ...(body !== undefined ? { b: body } : {}) };
  try {
    return await sendOnce(inner);
  } catch (e) {
    if (!(e instanceof ChannelError)) throw e;
    getChannel(true);
    return sendOnce(inner);
  }
}

/** The bytes of a file answer, as a Blob. */
export const answerBlob = (r) => new Blob([fromB64(r.b64 || '')], { type: r.t || 'application/octet-stream' });
