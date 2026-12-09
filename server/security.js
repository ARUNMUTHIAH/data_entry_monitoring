// Security controls in one place: response headers (Helmet), CORS, request checks against cross-site requests,
// login rate limiting, upload content checks, safe CSV cells, and an error handler that does not leak internals.
//
// Settings (server/.env, all optional):
//   TRUST_PROXY=1                  the app runs behind a reverse proxy (IIS, Nginx, load balancer): use its client IP / https
//   HTTPS_ONLY=true                the site is served only over HTTPS: browsers upgrade any http:// sub-request
//   HSTS_INCLUDE_SUBDOMAINS=false  send HSTS without includeSubDomains (when other subdomains are not fully HTTPS yet)
//   CORS_ORIGINS=https://a,https://b  other sites allowed to call the API from a browser (none by default)
import crypto from 'node:crypto';
import { logError, reqInfo } from './appLog.js';
import helmet from 'helmet';

const envList = (v) => String(v || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
const ALLOWED_ORIGINS = new Set(envList(process.env.CORS_ORIGINS));
const yes = (v) => /^(1|true|yes|on)$/i.test(String(v || ''));

/* ---------------- Response headers ---------------- */
/**
 * CSP built from what the React app really loads:
 *   scripts/styles  this server (Vite build), Google Fonts stylesheet
 *   fonts           Google Fonts files
 *   images          this server, data:/blob: (photo previews), https: (covers found by the ISBN lookup:
 *                   Open Library, archive.org, Google Books, googleusercontent)
 *   connect         this server, and the RFID reader agent on this PC (127.0.0.1 / localhost, any port)
 */
export function securityHeaders() {
  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
        connectSrc: ["'self'", 'http://127.0.0.1:*', 'http://localhost:*'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        scriptSrcAttr: ["'none'"],
        // Only when the whole site is HTTPS; on a plain-http LAN install it would break every request
        ...(yes(process.env.HTTPS_ONLY) ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    strictTransportSecurity: { maxAge: 31536000, includeSubDomains: process.env.HSTS_INCLUDE_SUBDOMAINS !== 'false' },
    frameguard: { action: 'deny' },
    noSniff: true,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    crossOriginEmbedderPolicy: false, // cover images come from other sites without CORP headers
  });
}

/** Browser features: only the camera is used (photo of a book cover / an operator), and only by this site. */
export function permissionsPolicy(_req, res, next) {
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), interest-cohort=()');
  next();
}

/** API answers hold personal and work data: never kept by browsers or shared caches (images set their own). */
export function noStore(_req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

/* ---------------- CORS ---------------- */
// The React app is served by this server (production) or through the Vite proxy (development): same origin,
// so no other site needs access. CORS_ORIGINS can name more.
export const corsOptions = {
  origin: (origin, cb) => cb(null, !origin || ALLOWED_ORIGINS.has(origin)),
  methods: ['GET', 'POST', 'PUT'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  maxAge: 600,
};

/* ---------------- Cross-site request checks (CSRF defence in depth) ---------------- */
// Logins use a Bearer token sent by the app's own code (not a cookie), so a browser never adds it to a request made
// by another site. In addition, every request that changes something must:
//   - be JSON (an HTML <form> on another site cannot send JSON), and
//   - not come from another site (Origin / Sec-Fetch-Site headers), unless that site is in CORS_ORIGINS.
const sameOrigin = (req, origin) => {
  try {
    const host = new URL(origin).host;
    const fwd = req.app.get('trust proxy') ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim() : '';
    return host === req.headers.host || (fwd && host === fwd);
  } catch { return false; }
};
export function csrfGuard(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (!req.is('application/json')) return res.status(415).json({ error: 'Requests must be sent as JSON.' });
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  const refuse = () => res.status(400).json({ error: 'This request came from another web site and was refused. Open the app from its own address and try again.' });
  if (origin && ALLOWED_ORIGINS.has(origin)) return next();
  // Modern browsers say themselves where a request comes from. This is right even behind a reverse proxy or
  // the Vite dev proxy, where the Host header the server sees is not the address in the browser.
  if (site) return site === 'same-origin' || site === 'none' ? next() : refuse();
  // Older browsers: compare the Origin with this server's address
  if (origin && !sameOrigin(req, origin)) return refuse();
  next();
}

/* ---------------- Input shape ---------------- */
/**
 * Query strings: only plain text values. "?a[b]=1" stays the text key "a[b]", and a repeated key keeps its first value,
 * so a route never gets an object or an array where it expects text. At most 100 keys, each value 2000 characters.
 */
export function parseQuery(str) {
  const out = Object.create(null);
  let n = 0;
  for (const [k, v] of new URLSearchParams(String(str || ''))) {
    if (++n > 100) break;
    if (k.length > 100 || BAD_KEYS.has(k) || k in out) continue;
    out[k] = v.slice(0, 2000);
  }
  return out;
}

const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DEPTH = 12;
const MAX_NODES = 50000;
/**
 * A JSON body from the browser, made safe to spread and merge: keys that could change object prototypes are dropped,
 * and very deep or very large structures are refused (400).
 */
export function sanitizeBody(body) {
  let nodes = 0;
  const walk = (v, depth) => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw Object.assign(new Error('The request has too much data in it.'), { status: 400, expose: true });
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) if (!BAD_KEYS.has(k)) out[k] = walk(x, depth + 1);
      return out;
    }
    return v;
  };
  return walk(body, 0);
}

/** A list of short texts from the browser (words, keys): anything else is dropped. */
export function textList(v, { max = 500, len = 80 } = {}) {
  if (!Array.isArray(v)) return [];
  return v.filter((x) => typeof x === 'string' || typeof x === 'number').map((x) => String(x).slice(0, len)).filter(Boolean).slice(0, max);
}

/* ---------------- Login rate limiting ---------------- */
// Too many wrong passwords: that username is locked for a while, and so is the address trying many usernames.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_USER = 8;
const MAX_PER_IP = 40; // higher: several operators may share one office address (or a proxy without TRUST_PROXY)
const fails = new Map(); // key -> { n, first }
const keyU = (u) => `u:${String(u || '').trim().toLowerCase()}`;
const keyI = (ip) => `i:${ip || ''}`;
const count = (k) => { const f = fails.get(k); if (!f || Date.now() - f.first > WINDOW_MS) { fails.delete(k); return null; } return f; };

/** Returns minutes to wait when this login may not be tried now, else 0. */
export function loginBlocked(username, ip) {
  for (const [k, max] of [[keyU(username), MAX_PER_USER], [keyI(ip), MAX_PER_IP]]) {
    const f = count(k);
    if (f && f.n >= max) return Math.max(1, Math.ceil((f.first + WINDOW_MS - Date.now()) / 60000));
  }
  return 0;
}
/** Counts a wrong password. Returns true when this one locked the username or the address. */
export function loginFailed(username, ip) {
  let locked = false;
  for (const [k, max] of [[keyU(username), MAX_PER_USER], [keyI(ip), MAX_PER_IP]]) {
    const f = count(k);
    if (f) f.n += 1; else fails.set(k, { n: 1, first: Date.now() });
    if (fails.get(k).n === max) locked = true;
  }
  return locked;
}
export function loginSucceeded(username) { fails.delete(keyU(username)); }
setInterval(() => { for (const k of fails.keys()) count(k); }, WINDOW_MS).unref();

/* ---------------- Uploaded files: is the content really what it claims to be? ---------------- */
const SIGNATURES = {
  'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/webp': (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
  'application/pdf': (b) => b.length > 5 && b.toString('latin1', 0, 5) === '%PDF-',
};
/** True when the file's first bytes match its declared type (a renamed HTML or script file is refused). */
export const contentMatches = (buf, type) => !!SIGNATURES[type]?.(buf);

/** Base64 text from the browser (with or without a data: prefix) -> Buffer, refusing text that is not base64. */
export function decodeBase64(data) {
  const s = String(data || '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return Buffer.alloc(0);
  return Buffer.from(s, 'base64');
}

/* ---------------- CSV ---------------- */
// A cell starting with = + - @ (or tab / return) is run as a formula by Excel. Text typed by operators (a title,
// an author) goes into exports, so such cells are kept as text with a leading apostrophe. Plain numbers stay numbers.
export function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

/* ---------------- Errors ---------------- */
/** Last Express error handler: bad JSON, too large, or anything else, without stack traces or database details. */
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, _next) {
  if (res.headersSent) return res.destroy(err);
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request could not be read.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'The file or data sent is too large.' });
  if (err.status && err.status < 500 && err.expose) return res.status(err.status).json({ error: err.message });
  const ref = serverErrorRef(err, req);
  res.status(500).json({ error: `Server error (ref ${ref}). Try again; if it keeps happening, tell the admin.` });
}
/** Logs an unexpected error with a short reference the user can quote; returns the reference. */
export function serverErrorRef(err, req) {
  const ref = crypto.randomBytes(4).toString('hex');
  rawConsoleError(`[${ref}] ${req?.method || ''} ${req?.path || ''}`, err);
  // Kept in the system log with the reference the user sees, so it can be found from the user's message
  logError('error', `Server error ${ref}: ${err?.message || err}`, { ...reqInfo(req), ref, status: 500, details: { stack: err?.stack, code: err?.code, sql: err?.sqlMessage } });
  return ref;
}
const rawConsoleError = console.error.bind(console);
