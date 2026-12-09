// System log (table app_logs): everything needed to look into a problem later, kept in the database.
//
//   level     info | warn | error
//   category  request  every change (POST / PUT / DELETE), every refused or failed request, every slow request
//             error    an unexpected server error (with the reference shown to the user and the stack)
//             auth     logins, wrong passwords, lockouts, logouts, auto logouts
//             client   errors in the browser (page crashes, scripts that failed, server not reachable)
//             job      background work: attendance sweep, email reports, backups, log clean-up
//             system   server start, database connected / lost, settings of the app
//             console  anything else the server printed with console.error / console.warn
//
// Never logged: passwords, tokens, request bodies, file contents.
// Writing never slows or breaks a request: entries are queued and written every 2 seconds. When the database is
// not reachable they are kept in memory (up to 2000) and also appended to server/logs/app-YYYY-MM-DD.log, so the
// problem that stopped the database is not lost either.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from './db.js';
import { sqlLocalDate } from './time.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FILE_DIR = path.join(here, 'logs');
export const LOG_KEEP_DAYS = 180;
const LEVELS = new Set(['info', 'warn', 'error']);
export const LOG_CATEGORIES = ['request', 'error', 'auth', 'client', 'job', 'system', 'console'];

const raw = { error: console.error.bind(console), warn: console.warn.bind(console) };
const queue = [];
let ready = false; // the table exists
let flushing = false;

const cut = (v, n) => (v === null || v === undefined ? null : String(v).slice(0, n));
/** Details as JSON text, at most 16 KB, without secrets. */
function detailsText(d) {
  if (d === undefined || d === null) return null;
  let t;
  try {
    t = JSON.stringify(d, (k, v) => {
      if (/pass(word)?|token|secret|authorization|cookie/i.test(k)) return '[hidden]';
      if (v instanceof Error) return { name: v.name, message: v.message, code: v.code, stack: v.stack };
      return v;
    });
  } catch { t = JSON.stringify({ text: String(d) }); }
  return t && t.length > 16000 ? JSON.stringify({ cut: true, text: t.slice(0, 15900) }) : t;
}

/**
 * Adds one entry. entry: { level, category, message, user, role, ip, method, path, status, ms, ref, details }.
 * Returns nothing and never throws.
 */
export function log(entry) {
  try {
    const level = LEVELS.has(entry.level) ? entry.level : 'info';
    const row = {
      created_at: new Date(),
      level,
      category: LOG_CATEGORIES.includes(entry.category) ? entry.category : 'system',
      message: cut(entry.message || '(no message)', 1000),
      user_code: cut(entry.user, 20),
      user_role: cut(entry.role, 10),
      ip_address: cut(entry.ip, 45),
      method: cut(entry.method, 8),
      path: cut(entry.path, 300),
      status: Number.isInteger(entry.status) ? entry.status : null,
      duration_ms: Number.isFinite(entry.ms) ? Math.min(2147483647, Math.round(entry.ms)) : null,
      ref: cut(entry.ref, 16),
      details: detailsText(entry.details),
    };
    queue.push(row);
    if (queue.length > 2000) queue.splice(0, queue.length - 2000); // the oldest go first when the database is away
  } catch { /* logging must never break the app */ }
}
export const logInfo = (category, message, extra = {}) => log({ ...extra, level: 'info', category, message });
export const logWarn = (category, message, extra = {}) => log({ ...extra, level: 'warn', category, message });
export const logError = (category, message, extra = {}) => log({ ...extra, level: 'error', category, message });

/** Who and where, from an Express request. */
export const reqInfo = (req) => (req ? {
  user: req.user?.id, role: req.user?.role, ip: req.ip, method: req.method, path: String(req.originalUrl || req.url || '').split('?')[0],
} : {});

function toFile(rows) {
  try {
    fs.mkdirSync(FILE_DIR, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    fs.appendFileSync(path.join(FILE_DIR, `app-${day}.log`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  } catch (e) { raw.error('System log file:', e.message); }
}

async function flush() {
  if (flushing || !queue.length) return;
  const pool = db();
  if (!ready || !pool) {
    // No database: keep the entries (sent when it is back) and put a copy in the log file now
    const fresh = queue.filter((r) => !r._filed);
    if (fresh.length) { toFile(fresh); fresh.forEach((r) => { r._filed = true; }); }
    return;
  }
  flushing = true;
  const rows = queue.splice(0, 200);
  try {
    const cols = ['created_at', 'level', 'category', 'message', 'user_code', 'user_role', 'ip_address', 'method', 'path', 'status', 'duration_ms', 'ref', 'details'];
    await pool.query(`INSERT INTO app_logs (${cols.join(', ')}) VALUES ?`, [rows.map((r) => cols.map((c) => r[c]))]);
  } catch (e) {
    queue.unshift(...rows);
    if (queue.length > 2000) queue.splice(0, queue.length - 2000);
    const fresh = rows.filter((r) => !r._filed);
    if (fresh.length) { toFile(fresh); fresh.forEach((r) => { r._filed = true; }); }
    raw.error('System log: could not write to the database:', e.code || e.message);
  } finally { flushing = false; }
}
setInterval(() => { flush(); }, 2000).unref();

/** Creates the table (called when the database connects). */
export async function initAppLog() {
  await db().query(`CREATE TABLE IF NOT EXISTS app_logs (
    id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    created_at   DATETIME(3)  NOT NULL,
    level        ENUM('info','warn','error') NOT NULL,
    category     VARCHAR(20)  NOT NULL,
    message      VARCHAR(1000) NOT NULL,
    user_code    VARCHAR(20)  NULL,
    user_role    VARCHAR(10)  NULL,
    ip_address   VARCHAR(45)  NULL,
    method       VARCHAR(8)   NULL,
    path         VARCHAR(300) NULL,
    status       SMALLINT     NULL,
    duration_ms  INT          NULL,
    ref          VARCHAR(16)  NULL,
    details      MEDIUMTEXT   NULL,
    KEY ix_app_logs_time (created_at),
    KEY ix_app_logs_level (level, created_at),
    KEY ix_app_logs_cat (category, created_at),
    KEY ix_app_logs_user (user_code, created_at),
    KEY ix_app_logs_ref (ref)
  )`);
  ready = true;
  await flush();
}
/** The database went away (settings changed, server down): keep entries in memory and in the file meanwhile. */
export function appLogOffline() { ready = false; }

/** Removes entries older than LOG_KEEP_DAYS (run once a day). */
export async function pruneAppLog() {
  if (!ready) return;
  const [r] = await db().query('DELETE FROM app_logs WHERE created_at < UTC_TIMESTAMP() - INTERVAL ? DAY LIMIT 50000', [LOG_KEEP_DAYS]);
  if (r.affectedRows) logInfo('job', `System log clean-up: ${r.affectedRows} entries older than ${LOG_KEEP_DAYS} days removed.`);
  // Old fallback files too
  try {
    for (const f of fs.readdirSync(FILE_DIR)) {
      const m = /^app-(\d{4}-\d{2}-\d{2})\.log$/.exec(f);
      if (m && Date.now() - new Date(m[1]).getTime() > LOG_KEEP_DAYS * 86400000) fs.rmSync(path.join(FILE_DIR, f));
    }
  } catch { /* no folder yet */ }
}

/* ---------------- Capturing ---------------- */
// Requests not worth a line when they work: the operator screen's heartbeat and the screens' regular refreshes
const QUIET = [/^\/api\/operator\/[^/]+\/activity$/, /^\/api\/session-policy$/, /^\/api\/auth\/me$/, /^\/api\/client-log$/];
const SLOW_MS = 3000;

/** Express middleware: one line per change, per refused or failed request, and per slow request. */
export function requestLogger(req, res, next) {
  const start = process.hrtime.bigint();
  // Keep the message of a refused request ({ error: '...' }) for the log line
  const json = res.json;
  res.json = function logged(obj) {
    if (res.statusCode >= 400 && obj && typeof obj.error === 'string') res.locals.errorMessage = obj.error.slice(0, 500);
    return json.call(this, obj);
  };
  res.on('finish', () => {
    try {
      const p = String(req.originalUrl || req.url || '').split('?')[0];
      if (!p.startsWith('/api/') || p.startsWith('/api/secure')) return;
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      const status = res.locals.innerStatus ?? res.statusCode;
      const change = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
      const quiet = QUIET.some((re) => re.test(p));
      if (status < 400 && ms < SLOW_MS && (!change || quiet)) return;
      const level = status >= 500 ? 'error' : status >= 400 || ms >= SLOW_MS ? 'warn' : 'info';
      const what = status >= 500 ? 'Server error' : status === 401 ? 'Not logged in' : status === 403 ? 'Refused (no access)'
        : status === 404 ? 'Not found' : status === 429 ? 'Too many tries' : status >= 400 ? 'Refused' : ms >= SLOW_MS ? 'Slow' : 'Done';
      log({
        ...reqInfo(req), level, category: 'request', path: p, status, ms,
        message: `${what}: ${req.method} ${p}${ms >= SLOW_MS ? ` (${(ms / 1000).toFixed(1)} s)` : ''}`,
        details: { query: Object.keys(req.query || {}).length ? req.query : undefined, error: res.locals.errorMessage, download: req.ticket || undefined },
      });
    } catch { /* never break the answer */ }
  });
  next();
}

/** Copies console.error / console.warn into the log (background jobs, libraries), and catches crashes. */
export function captureConsoleAndCrashes() {
  const fmt = (args) => args.map((a) => (a instanceof Error ? `${a.message}` : typeof a === 'object' ? (() => { try { return JSON.stringify(a); } catch { return String(a); } })() : String(a))).join(' ');
  const errOf = (args) => args.find((a) => a instanceof Error);
  console.error = (...args) => {
    raw.error(...args);
    const e = errOf(args);
    log({ level: 'error', category: 'console', message: fmt(args), details: e ? { stack: e.stack, code: e.code } : undefined });
  };
  console.warn = (...args) => {
    raw.warn(...args);
    log({ level: 'warn', category: 'console', message: fmt(args) });
  };
  process.on('uncaughtException', (e) => {
    raw.error('Uncaught exception:', e);
    log({ level: 'error', category: 'error', message: `Uncaught exception: ${e?.message || e}`, details: { stack: e?.stack } });
    flush().finally(() => setTimeout(() => process.exit(1), 300));
  });
  process.on('unhandledRejection', (e) => {
    raw.error('Unhandled promise rejection:', e);
    log({ level: 'error', category: 'error', message: `Unhandled promise rejection: ${e?.message || e}`, details: { stack: e?.stack } });
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      log({ level: 'info', category: 'system', message: `Server stopping (${sig}).` });
      flush().finally(() => process.exit(0));
      setTimeout(() => process.exit(0), 1500).unref();
    });
  }
}

/* ---------------- Reading (admin: Settings > Security & backups > System log) ---------------- */
const DATE = /^\d{4}-\d{2}-\d{2}$/;
function where(qy = {}) {
  const w = []; const args = [];
  if (LEVELS.has(qy.level)) { w.push('l.level = ?'); args.push(qy.level); }
  if (LOG_CATEGORIES.includes(qy.category)) { w.push('l.category = ?'); args.push(qy.category); }
  if (qy.user && /^[A-Za-z0-9_.-]{1,20}$/.test(qy.user)) { w.push('l.user_code = ?'); args.push(qy.user); }
  if (DATE.test(qy.from || '')) { w.push(`${sqlLocalDate('l.created_at')} >= ?`); args.push(qy.from); }
  if (DATE.test(qy.to || '')) { w.push(`${sqlLocalDate('l.created_at')} <= ?`); args.push(qy.to); }
  const text = String(qy.q || '').trim().slice(0, 100);
  if (text) {
    const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    w.push('(l.message LIKE ? OR l.path LIKE ? OR l.ref = ? OR l.user_code LIKE ? OR l.ip_address LIKE ?)');
    args.push(like, like, text, like, like);
  }
  return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', args };
}

export async function readAppLog(qy = {}) {
  const size = [25, 50, 100].includes(Number(qy.size)) ? Number(qy.size) : 50;
  const page = Math.max(1, Math.min(100000, Number.parseInt(qy.page, 10) || 1));
  const { sql, args } = where(qy);
  const [[rows], [[{ n }]], [users], [[counts]]] = await Promise.all([
    db().query(`SELECT l.*, u.full_name name FROM app_logs l LEFT JOIN users u ON u.code = l.user_code ${sql} ORDER BY l.id DESC LIMIT ? OFFSET ?`, [...args, size, (page - 1) * size]),
    db().query(`SELECT COUNT(*) n FROM app_logs l ${sql}`, args),
    db().query(`SELECT DISTINCT l.user_code id, u.full_name name FROM app_logs l LEFT JOIN users u ON u.code = l.user_code
                WHERE l.user_code IS NOT NULL AND l.created_at > UTC_TIMESTAMP() - INTERVAL 90 DAY ORDER BY name LIMIT 500`),
    db().query(`SELECT SUM(level = 'error') errors, SUM(level = 'warn') warnings FROM app_logs WHERE created_at > UTC_TIMESTAMP() - INTERVAL 1 DAY`),
  ]);
  return {
    rows: rows.map(rowOut), total: Number(n), page, size, pages: Math.max(1, Math.ceil(Number(n) / size)),
    users, last24h: { errors: Number(counts?.errors || 0), warnings: Number(counts?.warnings || 0) },
    categories: LOG_CATEGORIES, keepDays: LOG_KEEP_DAYS,
  };
}
const rowOut = (r) => {
  let details = null;
  try { details = r.details ? JSON.parse(r.details) : null; } catch { details = { text: r.details }; }
  return {
    id: Number(r.id), at: r.created_at, level: r.level, category: r.category, message: r.message,
    user: r.user_code ? { id: r.user_code, name: r.name || r.user_code, role: r.user_role } : null,
    ip: r.ip_address, method: r.method, path: r.path, status: r.status, ms: r.duration_ms, ref: r.ref, details,
  };
};

/** The log entries that match, as rows for a CSV download (at most 50 000). */
export async function appLogRows(qy = {}) {
  const { sql, args } = where(qy);
  const [rows] = await db().query(`SELECT l.*, u.full_name name FROM app_logs l LEFT JOIN users u ON u.code = l.user_code ${sql} ORDER BY l.id DESC LIMIT 50000`, args);
  return rows.map(rowOut);
}
