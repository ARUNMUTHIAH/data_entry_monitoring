// Encrypted API channel: every request and answer between the app and this server is encrypted end to end
// (on top of HTTPS, which is still needed: see the notes at the end).
//
// 1. Handshake  POST /api/secure/hello  { pub }  ->  { id, pub, salt }
//    The browser and the server each make a new X25519 key pair and agree on a shared secret. HKDF-SHA256 turns it
//    into two AES-256-GCM keys, one for each direction. Nothing secret is ever sent.
// 2. Every call POST /api/secure  { c: channel id, n: sequence, iv, d }
//    d = AES-GCM( { m: method, u: '/api/...', a: session token, b: body } ), so the address, the query, the login token
//    and the data are all hidden. The sequence number stops a captured request being sent again (replay).
//    The server answers 200 { iv, d } with d = AES-GCM( { s: status, j: JSON } or { s, t: type, b64: bytes } ),
//    bound to the request's sequence number so an answer cannot be swapped for another one.
// 3. Files the browser downloads itself (CSV, Excel, PDF, ZIP, backups) are too large or streamed, so the app asks
//    through the channel for a download ticket: GET /api/dl/<ticket> works once, within 60 seconds, from the same address.
//    The login token is never put in a link.
//
// A plain API call (not through the channel) is refused, except the handshake and a download ticket.
import crypto from 'node:crypto';
import express from 'express';
import { parseQuery, sanitizeBody } from './security.js';

const INFO = '2cqr-api-v1';
const IDLE_MS = 60 * 60 * 1000;            // a channel not used for an hour is dropped (the app makes a new one)
const LIFE_MS = 12 * 60 * 60 * 1000;       // and none lives longer than 12 hours
const MAX_CHANNELS = 20000;
const REPLAY_WINDOW = 4096;                // requests may arrive out of order, up to this many behind the newest
const TICKET_MS = 60 * 1000;
const OUTER_LIMIT = '12mb';                // an 8 MB upload, base64 again after encryption
const INNER_LIMIT = 1 * 1024 * 1024;
const INNER_UPLOAD_LIMIT = 8 * 1024 * 1024;
// Same paths as the larger JSON limit in index.js: documents and photos
const UPLOAD_PATHS = ['/api/admin/operators', '/api/admin/contractors', '/api/records', '/api/operator'];

// Files the browser downloads itself (a link): only these may be fetched with a ticket, and never through the channel
const DOWNLOADS = [
  /^\/api\/admin\/export\/download$/,
  /^\/api\/admin\/export\/images$/,
  /^\/api\/admin\/payment\/people\.csv$/,
  /^\/api\/admin\/system-log\.csv$/,
  /^\/api\/admin\/reports\/[a-z0-9_-]{1,40}\/(csv|xlsx|pdf)$/i,
  /^\/api\/admin\/backups\/[^/]{1,200}\/download$/,
  /^\/api\/admin\/operators\/[A-Za-z0-9_-]{1,40}\/address-proof$/,
];
const isDownload = (p) => DOWNLOADS.some((re) => re.test(p));
// Also allowed with a ticket (opened in a new tab), and through the channel (shown on the page)
const VIEWABLE = [/^\/api\/images\/\d{1,15}$/];
const ticketAllowed = (p) => isDownload(p) || VIEWABLE.some((re) => re.test(p));

const channels = new Map(); // id -> { kIn, kOut, created, used, ip, max, seen:Set }
const tickets = new Map();  // ticket -> { url, auth, ip, until }

const b64 = (buf) => Buffer.from(buf).toString('base64');
const unb64 = (s, max) => {
  if (typeof s !== 'string' || s.length > max || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;
  return Buffer.from(s, 'base64');
};
const fail = (res, status, error, code) => res.status(status).json({ error, code });

/* ---------------- Handshake ---------------- */
// Rate limit: each address may open at most this many channels a minute (the app needs one per tab, per hour)
const HELLO_PER_MIN = 60;
const hellos = new Map(); // ip -> { n, first }
function helloAllowed(ip) {
  const now = Date.now();
  const h = hellos.get(ip);
  if (!h || now - h.first > 60000) { hellos.set(ip, { n: 1, first: now }); return true; }
  h.n += 1;
  return h.n <= HELLO_PER_MIN;
}

function hello(req, res) {
  if (!helloAllowed(req.ip)) return fail(res, 429, 'Too many requests. Wait a minute and try again.', 'RATE');
  const pubIn = unb64(req.body?.pub, 64);
  if (!pubIn || pubIn.length !== 32) return fail(res, 400, 'The request could not be read.', 'HANDSHAKE');
  let secret; let serverPub;
  try {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
    const clientKey = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: pubIn.toString('base64url') }, format: 'jwk' });
    secret = crypto.diffieHellman({ privateKey, publicKey: clientKey });
    serverPub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  } catch { return fail(res, 400, 'The request could not be read.', 'HANDSHAKE'); }
  // A low-order public key gives an all-zero secret: refused
  if (secret.every((x) => x === 0)) return fail(res, 400, 'The request could not be read.', 'HANDSHAKE');
  const id = crypto.randomBytes(16).toString('hex');
  const salt = crypto.randomBytes(32);
  const key = (dir) => Buffer.from(crypto.hkdfSync('sha256', secret, salt, `${INFO}|${dir}|${id}`, 32));
  if (channels.size >= MAX_CHANNELS) dropOldest();
  const now = Date.now();
  channels.set(id, { kIn: key('c2s'), kOut: key('s2c'), created: now, used: now, ip: req.ip, max: 0, seen: new Set() });
  res.json({ v: 1, id, pub: b64(serverPub), salt: b64(salt) });
}

function dropOldest() {
  let oldest = null;
  for (const [id, c] of channels) if (!oldest || c.used < oldest[1].used) oldest = [id, c];
  if (oldest) channels.delete(oldest[0]);
}

/* ---------------- AES-256-GCM ---------------- */
function open(key, iv, data, aad) {
  if (data.length < 16) throw new Error('short');
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
}
function seal(key, plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const out = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  return { iv: b64(iv), d: b64(out) };
}

/** Sequence numbers: each one once; a number far behind the newest is refused. */
function freshSeq(ch, n) {
  if (!Number.isSafeInteger(n) || n < 1) return false;
  if (n <= ch.max - REPLAY_WINDOW || ch.seen.has(n)) return false;
  ch.seen.add(n);
  if (n > ch.max) {
    ch.max = n;
    if (ch.seen.size > REPLAY_WINDOW * 2) for (const s of ch.seen) if (s <= ch.max - REPLAY_WINDOW) ch.seen.delete(s);
  }
  return true;
}

const METHODS = new Set(['GET', 'POST', 'PUT']);
/** The inner address: an API path on this server, nothing else. */
function cleanUrl(u) {
  if (typeof u !== 'string' || u.length > 4096 || !u.startsWith('/api/')) return null;
  if (/[\\\s#]|%2e|%2f|%5c|\.\.|\/\//i.test(u.split('?')[0])) return null; // no tricks with dots, slashes or fragments
  if (u.startsWith('/api/secure') || u.startsWith('/api/dl/')) return null;
  return u;
}

/** Points the request at the inner API address, with a fresh, strictly parsed query. */
function retarget(req, method, url) {
  req.method = method;
  req.url = url;
  req.originalUrl = url;
  req.query = parseQuery(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
}

/* ---------------- The tunnel ---------------- */
function tunnel(req, res, next) {
  const { c, n, iv: ivIn, d } = req.body || {};
  const ch = typeof c === 'string' ? channels.get(c) : null;
  const now = Date.now();
  if (!ch || now - ch.used > IDLE_MS || now - ch.created > LIFE_MS) {
    if (ch) channels.delete(c);
    return fail(res, 409, 'The secure connection expired. Try again.', 'CHANNEL');
  }
  const iv = unb64(ivIn, 32);
  const data = unb64(d, 16 * 1024 * 1024);
  if (!iv || iv.length !== 12 || !data) return fail(res, 400, 'The request could not be read.', 'BAD_ENVELOPE');
  let plain;
  try {
    plain = open(ch.kIn, iv, data, `${INFO}|req|${c}|${n}`);
  } catch {
    // Wrong key (the server restarted) or a changed message: the app makes a new channel and tries again
    return fail(res, 409, 'The secure connection could not be used. Try again.', 'CHANNEL');
  }
  if (!freshSeq(ch, n)) return fail(res, 400, 'This request was already sent once and was refused.', 'REPLAY');
  ch.used = now;
  let inner;
  try { inner = JSON.parse(plain.toString('utf8')); } catch { inner = null; }
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return fail(res, 400, 'The request could not be read.', 'BAD_REQUEST');
  inner.size = plain.length;

  const method = String(inner.m || '').toUpperCase();
  const url = cleanUrl(inner?.u);
  if (!METHODS.has(method) || !url) return fail(res, 400, 'The request could not be read.', 'BAD_REQUEST');
  const path = url.split('?')[0];
  const limit = UPLOAD_PATHS.some((p) => path.startsWith(p)) ? INNER_UPLOAD_LIMIT : INNER_LIMIT;
  if (inner.size > limit) return fail(res, 413, 'The file or data sent is too large.', 'TOO_LARGE');

  // From here the answer is encrypted, whatever the route does
  const aadOut = `${INFO}|res|${c}|${n}`;
  const rawSend = res.send.bind(res);
  const sendSealed = (payload) => {
    res.locals.innerStatus = payload.s; // the real status, for the system log (the envelope itself is always 200)
    for (const h of ['Content-Disposition', 'ETag', 'Last-Modified', 'Content-Length']) res.removeHeader(h);
    res.status(200).type('application/json').setHeader('Cache-Control', 'no-store');
    return rawSend(JSON.stringify(seal(ch.kOut, Buffer.from(JSON.stringify(payload)), aadOut)));
  };
  res.json = (obj) => sendSealed({ s: res.statusCode, j: obj === undefined ? null : obj });
  res.send = (body) => {
    const t = String(res.get('Content-Type') || '').split(';')[0] || 'application/octet-stream';
    if (Buffer.isBuffer(body) || body instanceof Uint8Array) return sendSealed({ s: res.statusCode, t, b64: b64(body) });
    if (typeof body === 'string') return sendSealed({ s: res.statusCode, t, txt: body });
    if (body === undefined || body === null) return sendSealed({ s: res.statusCode });
    return res.json(body);
  };
  // Streamed answers (files) would go out unencrypted: never through the channel
  res.write = () => { throw Object.assign(new Error('Streamed answers are not sent through the secure channel.'), { status: 400, expose: true }); };
  res.sendFile = res.download = res.write;

  if (method === 'GET' && isDownload(path)) return res.status(400).json({ error: 'This file is downloaded with a download link.', code: 'USE_DOWNLOAD' });

  // The request now looks exactly like the plain call it carries: method, address, query, login, body
  retarget(req, method, url);
  delete req.headers.authorization;
  if (typeof inner.a === 'string' && /^[a-f0-9]{64}$/.test(inner.a)) req.headers.authorization = `Bearer ${inner.a}`;
  req.body = sanitizeBody(inner.b ?? {});
  req.encrypted = true;
  next();
}

/* ---------------- Download tickets ---------------- */
/** POST /api/files/ticket { url } (through the channel, logged in): a one-time link for a file download. */
export function createTicket(req, res) {
  const url = cleanUrl(req.body?.url);
  if (!url || !ticketAllowed(url.split('?')[0])) return res.status(400).json({ error: 'This file cannot be downloaded.' });
  const ticket = crypto.randomBytes(32).toString('hex');
  tickets.set(ticket, { url, auth: req.headers.authorization, ip: req.ip, until: Date.now() + TICKET_MS });
  res.json({ url: `/api/dl/${ticket}` });
}

/** GET /api/dl/<ticket>: becomes the download it was made for, once. */
function useTicket(req, res, next) {
  const id = req.path.slice('/api/dl/'.length);
  const t = /^[a-f0-9]{64}$/.test(id) ? tickets.get(id) : null;
  if (t) tickets.delete(id); // used once, even when refused below
  if (!t || t.until < Date.now() || t.ip !== req.ip) {
    return res.status(410).type('text/plain').send('This download link has expired. Go back to the page and click Download again.');
  }
  retarget(req, 'GET', t.url);
  req.headers.authorization = t.auth;
  req.encrypted = false;
  req.ticket = true;
  next();
}

/* ---------------- Wiring ---------------- */
/**
 * Installs the channel. Call after the CORS / cross-site checks and before any other body parser or route.
 * Mounted at the root (not at /api), because it changes req.url and Express restores a mount path afterwards.
 */
export function installSecureChannel(app) {
  app.post('/api/secure/hello', express.json({ limit: '4kb' }), hello);
  app.use('/api/secure', express.json({ limit: OUTER_LIMIT }));
  app.use((req, res, next) => {
    if (req.method === 'POST' && req.path === '/api/secure') return tunnel(req, res, next);
    if ((req.method === 'GET' || req.method === 'HEAD') && req.path.startsWith('/api/dl/')) return useTicket(req, res, next);
    if (req.path === '/api' || req.path.startsWith('/api/')) {
      return res.status(400).json({ error: 'This app needs an encrypted connection. Refresh the page.', code: 'ENCRYPTION_REQUIRED' });
    }
    next();
  });
}

// Old channels, tickets and rate counters are cleared every minute
setInterval(() => {
  const now = Date.now();
  for (const [id, c] of channels) if (now - c.used > IDLE_MS || now - c.created > LIFE_MS) channels.delete(id);
  for (const [id, t] of tickets) if (t.until < now) tickets.delete(id);
  for (const [ip, h] of hellos) if (now - h.first > 60000) hellos.delete(ip);
}, 60 * 1000).unref();

// Notes
// - HTTPS is still needed. This channel hides the data from anyone who can only watch the network, but the app's own
//   JavaScript comes from this server: someone who can change traffic (no HTTPS) could change the app itself.
// - Channels are kept in memory: after a restart the app makes a new one by itself (answer 409 CHANNEL).
//   With several server processes behind a load balancer, use sticky sessions.
