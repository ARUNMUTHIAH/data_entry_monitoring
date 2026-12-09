// Database connection settings, changed from the gear button on the login page, or by a logged-in admin in
// Settings > General > Database connection.
// The login page works also when the database cannot be reached (the app then starts without it, and only these routes answer).
//
// Who may change them on the login page: whoever knows the settings key. That is DB_SETTINGS_KEY in server/.env when
// set, otherwise Admin@123. Wrong keys count like wrong passwords (security.js), so the key cannot be guessed by trying.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { connSettings, DB_KEYS, DEFAULT_DB, SAVED_DB_FILE } from './db.js';
import { loginBlocked, loginFailed, loginSucceeded } from './security.js';
import { passwordProblem } from '../shared/password.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(here, '.env');
const KEYS = DB_KEYS;
const LIMIT_NAME = '#db-settings'; // wrong keys are counted under this name

/** Is the app connected to its database now? */
export const dbState = { connected: false, error: '' };

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
/** The settings key when DB_SETTINGS_KEY is not set in server/.env */
const DEFAULT_KEY = 'Admin@123';

function keyOk(key) {
  const want = process.env.DB_SETTINGS_KEY || DEFAULT_KEY;
  return typeof key === 'string' && key.length <= 200 && crypto.timingSafeEqual(sha(key), sha(want));
}

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

/** Checks the typed settings; an empty password keeps the current one. */
function cleanSettings(b = {}) {
  const host = String(b.host ?? '').trim();
  const port = Number(String(b.port ?? '').trim() || 3306);
  const user = String(b.user ?? '').trim();
  const name = String(b.database ?? '').trim();
  const password = typeof b.password === 'string' && b.password !== '' ? b.password : (process.env.DB_PASSWORD ?? DEFAULT_DB.DB_PASSWORD);
  if (!host || host.length > 255 || !/^[A-Za-z0-9._:\-[\]]+$/.test(host)) throw bad('Enter a valid server address (for example localhost or 10.0.0.5).');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad('Port must be a number from 1 to 65535 (MySQL uses 3306).');
  if (!user || user.length > 80 || /[\r\n]/.test(user)) throw bad('Enter the database user name.');
  if (password.length > 200 || /[\r\n]/.test(password)) throw bad('The password may not contain line breaks.');
  if (!name || name.length > 64 || !/^[A-Za-z0-9_]+$/.test(name)) throw bad('Database name may only contain letters, digits and _.');
  return { DB_HOST: host, DB_PORT: String(port), DB_USER: user, DB_PASSWORD: password, DB_NAME: name };
}

const FRIENDLY = {
  ER_ACCESS_DENIED_ERROR: 'The user name or password was not accepted by the database server.',
  ER_DBACCESS_DENIED_ERROR: 'This user may not open or create that database.',
  ECONNREFUSED: 'The server was found but nothing answered on that port. Is MySQL running, and is the port right?',
  ENOTFOUND: 'No server with that address was found.',
  EAI_AGAIN: 'No server with that address was found.',
  ETIMEDOUT: 'The server did not answer in time (wrong address, or a firewall in the way).',
  EHOSTUNREACH: 'The server cannot be reached from here.',
};
const friendly = (e) => FRIENDLY[e?.code] || `Could not connect (${e?.code || 'error'}).`;

/**
 * Tries the settings. Returns { ok, exists, isNew } or { ok: false, error }.
 * isNew: the database is missing or has no app data yet, so saving sets it up and needs the first "admin" password.
 */
async function tryConnect(s) {
  const { base, name } = connSettings(s);
  let conn;
  try {
    conn = await mysql.createConnection({ ...base, connectTimeout: 8000 });
    const [rows] = await conn.query('SHOW DATABASES LIKE ?', [name]);
    let isNew = rows.length === 0;
    if (!isNew) {
      const [[t]] = await conn.query("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'projects'", [name]);
      if (!t.n) isNew = true;
      else { const [[p]] = await conn.query(`SELECT COUNT(*) n FROM \`${name}\`.projects`); isNew = !p.n; }
    }
    return { ok: true, exists: rows.length > 0, isNew };
  } catch (e) {
    return { ok: false, error: friendly(e) };
  } finally { conn?.end().catch(() => {}); }
}

/** A value as one .env line (quoted when it has spaces, # or quotes). */
const envValue = (v) => (/^[A-Za-z0-9._:\-[\]@/+=,]*$/.test(v) ? v : v.includes("'") ? `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : `'${v}'`);

/**
 * Keeps the settings: in the saved-settings file (read first at every start, so they stay until changed again) and
 * in server/.env. Returns false when neither could be written.
 */
function keepSettings(s) {
  let kept = false;
  try {
    fs.mkdirSync(path.dirname(SAVED_DB_FILE), { recursive: true });
    fs.writeFileSync(SAVED_DB_FILE, JSON.stringify({ ...s, savedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    kept = true;
  } catch (e) { console.error('Database settings: could not write', SAVED_DB_FILE, e.code || e.message); }
  try { writeEnv(s); kept = true; } catch (e) { console.error('Database settings: could not write', ENV_FILE, e.code || e.message); }
  return kept;
}

/** Writes the DB_ lines in server/.env and keeps every other line as it is. */
function writeEnv(s) {
  const text = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';
  const done = new Set();
  const lines = text.split(/\r?\n/).map((line) => {
    const m = line.match(/^\s*(?:export\s+)?([A-Z_]+)\s*=/);
    if (m && KEYS.includes(m[1])) { done.add(m[1]); return `${m[1]}=${envValue(s[m[1]])}`; }
    return line;
  });
  const missing = KEYS.filter((k) => !done.has(k)).map((k) => `${k}=${envValue(s[k])}`);
  if (missing.length) { while (lines.length && lines[lines.length - 1] === '') lines.pop(); lines.push(...missing, ''); }
  if (text) fs.copyFileSync(ENV_FILE, `${ENV_FILE}.bak`); // the previous settings, in case
  fs.writeFileSync(ENV_FILE, lines.join('\n'), { mode: 0o600 });
}

/**
 * Routes (no login needed: they must work when the database is down; the settings key guards them).
 * reconnect: opens the database with the settings now in process.env and loads what the app needs from it.
 */
export function registerDbSettingsRoutes(app, { wrap, reconnect }) {
  // Lets the login page say that the database is not connected (no details)
  app.get('/api/db-settings/status', (_req, res) => res.json({ connected: dbState.connected }));

  // Every other call needs the key
  const guard = (req, res, next) => {
    const wait = loginBlocked(LIMIT_NAME, req.ip);
    if (wait) return res.status(429).json({ error: `Too many wrong keys. Try again in ${wait} minute${wait === 1 ? '' : 's'}.` });
    if (!keyOk(req.body?.key, req.ip)) {
      loginFailed(LIMIT_NAME, req.ip);
      return res.status(401).json({ error: 'Wrong settings key.' });
    }
    loginSucceeded(LIMIT_NAME);
    next();
  };

  app.post('/api/db-settings/unlock', guard, (_req, res) => res.json(currentView()));
  app.post('/api/db-settings/test', guard, wrap(async (req, res) => res.json(await testSettings(req.body))));
  app.post('/api/db-settings/save', guard, wrap(saveRoute(reconnect, (req) => `the login page (${req.ip})`)));
}

/** Save, answering { error, needsAdminPassword, current } when it fails, so the form can ask for the first admin password. */
const saveRoute = (reconnect, by) => async (req, res) => {
  try {
    res.json(await saveSettings(req.body, reconnect, by(req)));
  } catch (e) {
    if (e.status !== 400) throw e;
    res.status(400).json({ error: e.message, needsAdminPassword: !!e.needsAdminPassword, current: currentView() });
  }
};

/**
 * The same for a logged-in admin (Settings > General > Database connection): no settings key needed.
 * Register after the admin login check (requireRole('admin') on /api/admin).
 */
export function registerAdminDbSettingsRoutes(app, { wrap, reconnect }) {
  app.get('/api/admin/db-settings', (_req, res) => res.json(currentView()));
  app.post('/api/admin/db-settings/test', wrap(async (req, res) => res.json(await testSettings(req.body))));
  app.post('/api/admin/db-settings/save', wrap(saveRoute(reconnect, (req) => `Settings by ${req.user?.name || req.user?.id} (${req.ip})`)));
}

/** The current settings (never the password) */
function currentView() {
  const e = process.env;
  return {
    host: e.DB_HOST || DEFAULT_DB.DB_HOST, port: e.DB_PORT || DEFAULT_DB.DB_PORT, user: e.DB_USER || DEFAULT_DB.DB_USER,
    database: e.DB_NAME || DEFAULT_DB.DB_NAME, hasPassword: !!e.DB_PASSWORD, connected: dbState.connected,
  };
}

async function testSettings(body) {
  const s = cleanSettings(body);
  const r = await tryConnect(s);
  if (!r.ok) throw bad(r.error);
  const message = !r.exists ? `Database "${s.DB_NAME}" does not exist yet. Saving creates it; enter a password for its first "admin" login.`
    : r.isNew ? `Database "${s.DB_NAME}" found, but it has no app data yet. Saving sets it up; enter a password for its first "admin" login.`
      : `Database "${s.DB_NAME}" found.`;
  return { ok: true, isNew: r.isNew, message };
}

/** What the app uses now, for messages: "data_entry_monitor" on localhost */
const nowUsing = () => `The app still uses "${process.env.DB_NAME || 'data_entry_monitor'}" on ${process.env.DB_HOST || 'localhost'}.`;

/**
 * Checks the connection, then opens the new database; only then is .env written. Nothing changes if any step fails.
 * A new database (missing, or without app data) is set up with its starting data and needs body.adminPassword:
 * the password of its first "admin" login.
 */
async function saveSettings(body, reconnect, by) {
  const s = cleanSettings(body);
  const r = await tryConnect(s);
  if (!r.ok) throw bad(`${r.error} Nothing was changed. ${nowUsing()}`);
  let adminPassword = '';
  if (r.isNew) {
    adminPassword = typeof body?.adminPassword === 'string' ? body.adminPassword : '';
    const problem = adminPassword ? passwordProblem(adminPassword, 'admin') : `Database "${s.DB_NAME}" is new. Enter a password for its first "admin" login.`;
    if (problem) throw Object.assign(bad(`${problem} Nothing was changed.`), { needsAdminPassword: true });
  }
  const before = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const beforePw = process.env.INITIAL_ADMIN_PASSWORD;
  Object.assign(process.env, s);
  // initDb() reads the first admin password from INITIAL_ADMIN_PASSWORD: only while this database is set up
  if (adminPassword) process.env.INITIAL_ADMIN_PASSWORD = adminPassword;
  try {
    await reconnect();
  } catch (e) {
    // Put the old settings back and reopen the old database
    for (const k of KEYS) { if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; }
    console.error('Database settings: new settings failed:', e.code || e.message);
    await reconnect().catch(() => {});
    throw bad(`"${s.DB_NAME}" could not be set up (${e.code || e.message}). Nothing was changed. ${nowUsing()}`);
  } finally {
    if (beforePw === undefined) delete process.env.INITIAL_ADMIN_PASSWORD; else process.env.INITIAL_ADMIN_PASSWORD = beforePw;
  }
  const kept = keepSettings(s);
  const warn = kept ? '' : ' Warning: the settings could not be written to disk, so they are lost when the app restarts.';
  if (adminPassword) {
    console.log(`Database settings changed from ${by}: new database ${s.DB_HOST}:${s.DB_PORT}/${s.DB_NAME} set up with its first "admin" login`);
    return { ok: true, message: `Saved. The app now uses the new database "${s.DB_NAME}" on ${s.DB_HOST}. Log in as "admin" with the password you entered.${warn}` };
  }
  console.log(`Database settings changed from ${by}: ${s.DB_HOST}:${s.DB_PORT}/${s.DB_NAME} as ${s.DB_USER}`);
  return { ok: true, message: `Saved. The app now uses "${s.DB_NAME}" on ${s.DB_HOST}. This stays until you change it here.${warn}` };
}
