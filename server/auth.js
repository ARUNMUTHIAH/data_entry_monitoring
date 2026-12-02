// Login, sessions and passwords, stored in MySQL.
// Passwords: scrypt with a random salt ("scrypt$<salt>$<hash>"). Session tokens are stored as SHA-256 hashes.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { db } from './db.js';
import { idleLogoutMinutes } from './appSettings.js';

const SESSION_HOURS = 14;
const scrypt = promisify(crypto.scrypt);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$${salt}$${crypto.scryptSync(String(pw), salt, 32).toString('hex')}`;
}
// Async (runs on the thread pool): many people logging in at once must not freeze the server for everyone else
export async function checkPassword(pw, stored) {
  const [kind, salt, hash] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const got = await scrypt(String(pw), salt, 32);
  const want = Buffer.from(hash, 'hex');
  return want.length === got.length && crypto.timingSafeEqual(got, want);
}

const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

const COMMON = new Set(['password', 'password1', 'password123', '12345678', '123456789', '1234567890', 'qwerty123', 'qwertyuiop', 'iloveyou', 'admin123', 'admin1234', 'welcome1', 'welcome123', 'letmein123', 'change-me-now', 'changeme', 'abc12345', '11111111', '00000000']);
/** Password rules for a new or changed password: returns a message, or '' when it is acceptable. */
export function passwordProblem(pw, username = '') {
  const p = String(pw || '');
  if (p.length < 8 || p.length > 200) return 'The password needs 8 to 200 characters.';
  if (!/[A-Za-z]/.test(p) || !/\d/.test(p)) return 'The password needs at least one letter and one digit.';
  if (COMMON.has(p.toLowerCase())) return 'That password is too easy to guess. Choose another.';
  if (username && p.toLowerCase().includes(String(username).toLowerCase())) return 'The password must not contain the username.';
  return '';
}

/** The user as the app sees it (no password hash). */
export async function loadUser(code) {
  const [[u]] = await db().query(
    `SELECT u.code, u.username, u.role, u.full_name, u.initials, u.title, u.status, c.code AS pc
     FROM users u LEFT JOIN operators o ON o.user_code = u.code LEFT JOIN computers c ON c.id = o.computer_id WHERE u.code = ?`, [code]);
  if (!u) return null;
  return {
    id: u.code, name: u.full_name, initials: u.initials || u.full_name.split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase(),
    role: u.role, title: u.title || (u.role === 'operator' ? `Operator${u.pc ? `, ${u.pc}` : ''}` : 'Admin'), pc: u.pc || null, status: u.status,
  };
}

/** Checks username and password. Returns the user or throws an Error with a message for the login screen. */
export async function verifyLogin(username, password) {
  const [[u]] = await db().query('SELECT code, password_hash, status FROM users WHERE username = ?', [String(username || '').trim().toLowerCase()]);
  // An unknown username takes as long as a wrong password, so timing does not tell which usernames exist
  if (!u) { await checkPassword(password, DUMMY_HASH); throw new Error('Wrong username or password.'); }
  if (!(await checkPassword(password, u.password_hash))) throw new Error('Wrong username or password.');
  if (u.status !== 'active') throw new Error('This login is not active yet. Ask the admin to activate it.');
  return loadUser(u.code);
}

// Small cache so every request does not go to the database server
const cache = new Map(); // token hash -> { user, until }

export async function createSession(user, req) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_HOURS * 3600 * 1000);
  await db().query('INSERT INTO user_sessions SET ?', [{
    user_code: user.id, token_hash: sha256(token), ip_address: String(req.ip || '').slice(0, 45), user_agent: String(req.headers['user-agent'] || '').slice(0, 255), expires_at: expires, last_seen_at: new Date(),
  }]);
  await db().query('UPDATE users SET last_login_at = UTC_TIMESTAMP() WHERE code = ?', [user.id]);
  return token;
}

export async function sessionUser(token) {
  if (!token) return null;
  const h = sha256(token);
  const c = cache.get(h);
  if (c && c.until > Date.now()) return c.user;
  const [[s]] = await db().query(
    'SELECT user_code, TIMESTAMPDIFF(SECOND, COALESCE(last_seen_at, created_at), UTC_TIMESTAMP()) quiet FROM user_sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > UTC_TIMESTAMP()', [h]);
  if (!s) { cache.delete(h); return null; }
  // Auto logout (Settings > Security): no request at all for longer than the limit (browser closed, computer asleep).
  // The open screen ends an idle login itself, from the keyboard and mouse.
  const idleMin = idleLogoutMinutes();
  if (idleMin > 0 && Number(s.quiet) > idleMin * 60) {
    cache.delete(h);
    await db().query('UPDATE user_sessions SET revoked_at = UTC_TIMESTAMP() WHERE token_hash = ?', [h]);
    return null;
  }
  // Last seen: written at most once a minute (when the cache entry is renewed)
  await db().query('UPDATE user_sessions SET last_seen_at = UTC_TIMESTAMP() WHERE token_hash = ?', [h]);
  const user = await loadUser(s.user_code);
  if (!user || user.status !== 'active') return null;
  cache.set(h, { user, until: Date.now() + 60 * 1000 });
  return user;
}

export async function endSession(token) {
  if (!token) return;
  const h = sha256(token);
  cache.delete(h);
  await db().query('UPDATE user_sessions SET revoked_at = UTC_TIMESTAMP() WHERE token_hash = ?', [h]);
}

/** Drops cached sessions of a user (after a password change or deactivation). */
export function forgetUser(code) {
  for (const [h, c] of cache) if (c.user.id === code) cache.delete(h);
}
export async function revokeUserSessions(code) {
  forgetUser(code);
  await db().query('UPDATE user_sessions SET revoked_at = UTC_TIMESTAMP() WHERE user_code = ? AND revoked_at IS NULL', [code]);
}
