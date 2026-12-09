// MySQL storage for book records, drafts, accession numbers and the admin's form settings.
// Connection details come from server/.env (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { formatAccession } from '../shared/accession.js';
import { sqlLocalDate } from './time.js';
import { migrate, migrateAfter } from './migrations.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(here, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

/** The connection used when nothing else is set: MySQL on this computer. */
export const DEFAULT_DB = { DB_HOST: 'localhost', DB_PORT: '3306', DB_USER: 'root', DB_PASSWORD: 'cqr123', DB_NAME: 'data_entry_monitor' };
export const DB_KEYS = Object.keys(DEFAULT_DB);
/**
 * The connection saved from the gear button on the login page (or Settings). It is kept in its own file, outside the
 * program files, so it stays the same after a restart, a new version or a deploy, until it is changed again.
 * DB_SETTINGS_FILE (set by the desktop app) or server/storage/db-settings.json. What is saved there wins over .env.
 */
export const SAVED_DB_FILE = process.env.DB_SETTINGS_FILE || path.join(here, 'storage', 'db-settings.json');
try {
  const saved = JSON.parse(fs.readFileSync(SAVED_DB_FILE, 'utf8'));
  for (const k of DB_KEYS) {
    if (typeof saved?.[k] === 'string' && (saved[k] !== '' || k === 'DB_PASSWORD')) process.env[k] = saved[k];
  }
} catch { /* nothing saved yet */ }
for (const [k, v] of Object.entries(DEFAULT_DB)) if (process.env[k] === undefined || (k !== 'DB_PASSWORD' && process.env[k] === '')) process.env[k] = v;

/** Connection settings, read from process.env each time (they can be changed from the login page: server/dbSettings.js). */
export function connSettings(env = process.env) {
  const name = env.DB_NAME || 'data_entry_monitor';
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error('DB_NAME may only contain letters, digits and _');
  return {
    name,
    base: {
      host: env.DB_HOST || 'localhost',
      port: Number(env.DB_PORT || 3306),
      user: env.DB_USER,
      password: env.DB_PASSWORD,
      charset: 'utf8mb4',
      connectTimeout: 10000,
      timezone: 'Z', // dates are stored in UTC and shown in local time by the app
      dateStrings: ['DATE'], // DATE columns (work days, project start) come back as 'YYYY-MM-DD'
    },
  };
}

let pool;
export const db = () => pool;

/** Field key on the form -> column in `books`. Anything else goes into custom_fields (JSON). */
export const COLUMNS = {
  rfid: 'rfid', isbn: 'isbn', language: 'language', title: 'title', subtitle: 'subtitle', edition: 'edition',
  author: 'author', otherAuthors: 'other_authors', publisher: 'publisher', place: 'place', year: 'pub_year',
  pages: 'pages', series: 'series', price: 'price', keywords: 'keywords', ddc: 'ddc',
  bookNumber: 'book_number', callNumber: 'call_number', supplier: 'supplier',
  cd: 'has_cd', cdNumber: 'cd_number', damaged: 'is_damaged', withdrawn: 'is_withdrawn',
  classScheme: 'class_scheme',
};
const SKIP = new Set(['accession', 'quantity']);
/** A field added by the admin. It gets its own column in `books` (named like the key), and is also kept in books.custom_fields. */
export const isCustomKey = (k) => /^c_[a-zA-Z0-9_]{1,36}$/.test(String(k || ''));

/* ---------------- Columns for the fields the admin adds ---------------- */
// lower-case key -> column name in `books`. Filled at start and whenever a new field is added.
const customCols = new Map();

async function loadCustomCols(conn) {
  const [rows] = await conn.query("SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'books' AND COLUMN_NAME LIKE 'c\\_%'");
  customCols.clear();
  for (const { c } of rows) if (isCustomKey(c)) customCols.set(c.toLowerCase(), c);
}

/**
 * Makes sure every field the admin added has its own column in `books`. A new column is added once
 * (ALTER TABLE), and the values saved before in custom_fields are copied into it. Safe to call often:
 * it does nothing when every column is already there. Never call inside a transaction (ALTER commits it).
 * Returns the columns added.
 */
export async function ensureCustomColumns(keys) {
  const want = [...new Set((keys || []).filter(isCustomKey))];
  if (!want.some((k) => !customCols.has(k.toLowerCase()))) return [];
  const conn = await pool.getConnection();
  const added = [];
  try {
    await loadCustomCols(conn); // another computer may have added it a moment ago
    for (const k of want) {
      if (customCols.has(k.toLowerCase())) continue;
      try {
        await conn.query('ALTER TABLE books ADD COLUMN ?? TEXT NULL', [k]);
      } catch (e) {
        if (e.code !== 'ER_DUP_FIELDNAME') throw e; // added at the same moment elsewhere: fine
      }
      const jpath = `$."${k}"`;
      await conn.query(
        "UPDATE books SET ?? = NULLIF(JSON_UNQUOTE(JSON_EXTRACT(custom_fields, ?)), '') WHERE ?? IS NULL AND JSON_CONTAINS_PATH(custom_fields, 'one', ?)",
        [k, jpath, k, jpath],
      );
      customCols.set(k.toLowerCase(), k);
      added.push(k);
    }
  } finally { conn.release(); }
  if (added.length) console.log(`New form field columns added to books: ${added.join(', ')}`);
  return added;
}

/** The column of a field the admin added, or null when it has none (yet). */
export const customColumnOf = (key) => (isCustomKey(key) && customCols.get(String(key).toLowerCase())) || null;

/** Before a save: add any missing column. If that fails, the value is still kept in custom_fields, so nothing is lost. */
async function ensureColumnsFor(fields) {
  try { await ensureCustomColumns(Object.keys(fields || {})); } catch (e) { console.error('Could not add a column for a new form field:', e.message); }
}

/** An accession number that is already in use. `taken` lists them, `nextFree` is the next free number. */
export class AccessionTakenError extends Error {
  constructor(taken, nextFree) {
    super(`Accession ${taken.join(', ')} ${taken.length > 1 ? 'are' : 'is'} already used. The next free number is ${nextFree}.`);
    this.code = 'ACCESSION_TAKEN';
    this.taken = taken;
    this.nextFree = nextFree;
  }
}

/** Reads a .sql file next to this one and splits it into single statements (comments removed). The files hold
 *  only plain DDL/INSERTs (no procedures, no ';' inside strings), so a statement ends with ';' at the end of a line. */
async function sqlStatements(file) {
  const text = (await fs.promises.readFile(path.join(here, file), 'utf8')).replace(/--.*$/gm, '');
  return text.split(/;[ \t]*(?:\r?\n|$)/).map((x) => x.trim()).filter(Boolean);
}

/** Creates the database and tables if they are missing (same statements as schema.sql), after bringing old tables up to date. */
export async function initDb() {
  const { name: DB_NAME, base } = connSettings();
  const admin = await mysql.createConnection(base);
  try {
    await admin.query(`CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await admin.query(`USE \`${DB_NAME}\``);
    await migrate(admin);
    // One statement per query: the connection never allows several statements in one call
    for (const stmt of await sqlStatements('schema.sql')) await admin.query(stmt.replaceAll('data_entry_monitor', DB_NAME));
    // A new database gets its starting data once (seed.sql); after that everything is changed in the app
    const [[{ n }]] = await admin.query('SELECT COUNT(*) n FROM projects');
    if (!n) {
      const pw = process.env.INITIAL_ADMIN_PASSWORD;
      const { passwordProblem } = await import('../shared/password.js');
      const pp = pw ? passwordProblem(pw, 'admin') : 'it is not set.';
      if (pp) throw new Error(`New database: INITIAL_ADMIN_PASSWORD in server/.env is needed for the first "admin" login, and ${pp.charAt(0).toLowerCase()}${pp.slice(1)}`);
      for (const stmt of await sqlStatements('seed.sql')) await admin.query(stmt);
      const { hashPassword } = await import('./auth.js');
      await admin.query("UPDATE users SET password_hash = ? WHERE username = 'admin'", [hashPassword(pw)]);
      console.log('New database: starting data added. Log in as "admin" with INITIAL_ADMIN_PASSWORD.');
    }
    await migrateAfter(admin);
  } finally { await admin.end(); }
  // The database is on another server (each round trip ~0.2 s): keep connections open instead of reconnecting
  // after a minute idle (a new connection costs several round trips), and keep them alive through firewalls.
  const old = pool;
  pool = mysql.createPool({
    ...base, database: DB_NAME, waitForConnections: true, connectionLimit: 10,
    maxIdle: 10, idleTimeout: 4 * 3600 * 1000, enableKeepAlive: true, keepAliveInitialDelay: 30000,
  });
  pool.on('connection', (conn) => conn.query("SET time_zone = '+00:00'"));
  const conn = await pool.getConnection();
  try { await loadCustomCols(conn); } finally { conn.release(); }
  // Open a few connections now so the first saves do not pay for connecting
  const warm = await Promise.all(Array.from({ length: 3 }, () => pool.getConnection().catch(() => null)));
  warm.forEach((c) => c?.release());
  // Switched to new settings: close the connections to the old database
  if (old) old.end().catch(() => {});
  return DB_NAME;
}

const parseJson = (v, fallback) => {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
};

/** A `books` row -> the record shape the app uses. `key` (the row id) identifies a record; accession can be empty. */
export function rowToRecord(r) {
  const fields = { accession: r.accession || '' };
  for (const [key, col] of Object.entries(COLUMNS)) fields[key] = r[col] === null || r[col] === undefined ? '' : String(r[col]);
  Object.assign(fields, parseJson(r.custom_fields, {}));
  // A field the admin added: its own column is the main copy
  for (const col of customCols.values()) if (r[col] !== null && r[col] !== undefined) fields[col] = String(r[col]);
  return {
    key: String(r.id), acc: r.accession || '', accNo: r.accession_no, status: r.status, batch: r.batch_id, copy: r.copy_no, copies: r.copies, operator: r.operator_id,
    rfid: r.rfid || '', rfidProgrammedAt: r.rfid_programmed_at || null, fields, ignore: parseJson(r.spell_ignore, []),
    title: r.title || '', isbn: r.isbn || '', author: r.author || '', edition: r.edition || '',
    result: { label: r.result_label || 'Saved', tone: r.result_tone || 'gray' },
    draft: false, createdAt: r.created_at, updatedAt: r.updated_at, coverImageId: r.cover_image_id || null,
  };
}

function recordToColumns(fields) {
  const cols = {};
  const custom = {};
  for (const [k, v] of Object.entries(fields)) {
    if (SKIP.has(k)) continue;
    if (COLUMNS[k]) { cols[COLUMNS[k]] = v === '' ? null : v; continue; }
    custom[k] = v;
    // A field the admin added: also in its own column
    const col = isCustomKey(k) && customCols.get(k.toLowerCase());
    if (col) cols[col] = v === '' || v === null || v === undefined ? null : String(v);
  }
  cols.custom_fields = JSON.stringify(custom);
  return cols;
}

/* ---------------- Accession numbers ---------------- */

/** Which of these accessions are already saved. */
async function takenOf(conn, list, exceptIds = []) {
  if (!list.length) return [];
  const [rows] = await conn.query(
    `SELECT accession FROM books WHERE accession IN (?) ${exceptIds.length ? 'AND id NOT IN (?)' : ''}`,
    exceptIds.length ? [list, exceptIds] : [list],
  );
  return rows.map((r) => r.accession);
}

/** Saved books that already carry any of these accessions: [{ acc, key, title }]. For the check while typing. */
export async function accessionOwners(list, exceptIds = []) {
  const accs = [...new Set(list.filter(Boolean))];
  if (!accs.length) return [];
  const ex = exceptIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const [rows] = await pool.query(
    `SELECT id, accession, title FROM books WHERE accession IN (?) ${ex.length ? 'AND id NOT IN (?)' : ''} ORDER BY accession_no, accession`,
    ex.length ? [accs, ex] : [accs],
  );
  return rows.map((r) => ({ acc: r.accession, key: String(r.id), title: r.title || '' }));
}

/**
 * First `count` consecutive free numbers from `start`, skipping numbers already used
 * (for example ones typed by hand on another computer).
 */
async function freeRun(conn, start, count, fmt) {
  let n = start;
  for (let tries = 0; tries < 200; tries++) {
    const list = Array.from({ length: count }, (_, i) => formatAccession(n + i, fmt));
    const taken = await takenOf(conn, list);
    if (!taken.length) return n;
    const [[m]] = await conn.query('SELECT MAX(accession_no) mx FROM books WHERE accession IN (?)', [taken]);
    n = Math.max(n + 1, (m.mx || n) + 1);
  }
  throw new Error('Could not find free accession numbers. Check the register.');
}

/** The next number the database will give, already formatted. Skips numbers used by hand. */
export async function peekAccession(fmt, counter = null) {
  // counter: the counter value just written by a save (saves reading it again)
  const start = counter ?? (await pool.query('SELECT next_value FROM accession_counter WHERE id = 1'))[0][0].next_value;
  const n = await freeRun(pool, start, 1, fmt);
  return { number: n, accession: formatAccession(n, fmt) };
}

/**
 * Highest number already used in the series of this format: accessions with the same prefix and suffix
 * (e.g. LIB000020 counts for prefix "LIB", not for prefix "An"). A new prefix starts a new series.
 */
const regexEscape = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
async function highestInSeries(conn, fmt) {
  const re = `^${regexEscape(fmt?.prefix)}[0-9]+${regexEscape(fmt?.suffix)}$`;
  const [[m]] = await conn.query('SELECT MAX(accession_no) mx FROM books WHERE accession_no IS NOT NULL AND accession REGEXP ?', [re]);
  return m.mx || null;
}

/** Admin: counter value, highest number used in this format's series, and how many records have no accession yet. */
export async function accessionStatus(fmt) {
  const [[c]] = await pool.query('SELECT next_value FROM accession_counter WHERE id = 1');
  const [[m]] = await pool.query('SELECT SUM(accession IS NULL) none FROM books');
  return { next: c.next_value, nextFormatted: formatAccession(c.next_value, fmt), highestUsed: await highestInSeries(pool, fmt), withoutAccession: Number(m.none || 0) };
}

/**
 * Admin: set the next number. It cannot go back to or below a number already used with the same prefix and
 * suffix, so no duplicate is possible (saving also skips any number whose full text is taken).
 */
export async function setNextAccession(n, fmt) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('SELECT next_value FROM accession_counter WHERE id = 1 FOR UPDATE');
    const mx = await highestInSeries(conn, fmt);
    if (mx && n <= mx) throw Object.assign(new Error(`The next number must be above ${mx}: ${formatAccession(mx, fmt)} is already used.`), { code: 'BAD_NEXT' });
    await conn.query('UPDATE accession_counter SET next_value = ? WHERE id = 1', [n]);
    await conn.commit();
    return n;
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

/**
 * Works out the accession numbers for `quantity` copies inside a locked transaction.
 * plan: { kind: 'next' }                        next free numbers from the database counter
 *       { kind: 'manual', number, text }        typed by the operator (number null = free text, one copy only)
 *       { kind: 'none' }                        no accession yet
 * Returns [{ accession, accession_no }] and moves the counter past any number used.
 */
async function allocate(conn, plan, quantity, fmt, exceptIds = []) {
  const [[c]] = await conn.query('SELECT next_value FROM accession_counter WHERE id = 1 FOR UPDATE');
  if (plan.kind === 'none') return Array.from({ length: quantity }, () => ({ accession: null, accession_no: null }));

  let numbers;
  if (plan.kind === 'next') {
    const start = await freeRun(conn, c.next_value, quantity, fmt);
    numbers = Array.from({ length: quantity }, (_, i) => start + i);
  } else if (plan.number === null || plan.number === undefined) {
    const taken = await takenOf(conn, [plan.text], exceptIds);
    if (taken.length) throw new AccessionTakenError(taken, formatAccession(await freeRun(conn, c.next_value, 1, fmt), fmt));
    return [{ accession: plan.text, accession_no: null }];
  } else {
    numbers = Array.from({ length: quantity }, (_, i) => plan.number + i);
    const taken = await takenOf(conn, numbers.map((n) => formatAccession(n, fmt)), exceptIds);
    if (taken.length) throw new AccessionTakenError(taken, formatAccession(await freeRun(conn, c.next_value, quantity, fmt), fmt));
  }
  const last = numbers[numbers.length - 1];
  if (last + 1 > c.next_value) await conn.query('UPDATE accession_counter SET next_value = ? WHERE id = 1', [last + 1]);
  return numbers.map((n) => ({ accession: formatAccession(n, fmt), accession_no: n }));
}

const raceError = () => Object.assign(new Error('That accession number was saved on another computer a moment ago. Save again to use the next free number.'), { code: 'ACCESSION_TAKEN', taken: [], nextFree: '' });
const dupAccession = (e) => e.code === 'ER_DUP_ENTRY' && /uq_books_accession/.test(e.message);
const dupRfid = (e) => e.code === 'ER_DUP_ENTRY' && /uq_books_rfid/.test(e.message);
const rfidRaceError = () => Object.assign(new Error('One of these RFID tags was saved on another book a moment ago. Read a new tag and save again.'), { code: 'RFID_TAKEN', taken: [] });

/** Saved books that already carry any of these tags: [{ rfid, key, acc, title }]. */
export async function rfidOwners(tags, exceptIds = []) {
  const list = [...new Set(tags.filter(Boolean))];
  if (!list.length) return [];
  const ex = exceptIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const [rows] = await pool.query(
    `SELECT id, rfid, accession, title FROM books WHERE rfid IN (?) ${ex.length ? 'AND id NOT IN (?)' : ''}`,
    ex.length ? [list, ex] : [list],
  );
  return rows.map((r) => ({ rfid: r.rfid, key: String(r.id), acc: r.accession || '', title: r.title || '' }));
}

/**
 * Saves `quantity` copies in one transaction. Quantity 4 from 073453 gets 073453..073456,
 * even when other computers save at the same time.
 */
export async function insertCopies({ fields, quantity, operatorId, isbn13, result, ignore, copyOf, plan, fmt, afterInsert }) {
  await ensureColumnsFor(fields); // before the transaction: ALTER TABLE would commit it
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const accs = await allocate(conn, plan, quantity, fmt);
    const batch = quantity > 1 ? `B-${crypto.randomBytes(5).toString('hex')}` : null;
    const cols = recordToColumns(fields);
    const saved = [];
    const logRows = [];
    for (let i = 0; i < quantity; i++) {
      const { accession, accession_no } = accs[i];
      const row = {
        ...cols, ...copyOf(i), accession, accession_no, batch_id: batch, copy_no: i + 1, copies: quantity, isbn13: isbn13 || null,
        spell_ignore: JSON.stringify(ignore || []), result_label: result.label, result_tone: result.tone, operator_id: operatorId,
      };
      const [r] = await conn.query('INSERT INTO books SET ?', [row]);
      logRows.push([r.insertId, accession, 'create', operatorId, JSON.stringify(fields)]);
      saved.push({ key: String(r.insertId), acc: accession || '' });
    }
    // The history rows of every copy in one statement (one trip to the database instead of one per copy)
    await conn.query('INSERT INTO book_edit_log (book_id, accession, action, changed_by, new_values) VALUES ?', [logRows]);
    // Rows that belong with the new books (flags, DDC questions), in the same transaction
    if (afterInsert) await afterInsert(conn, saved.map((x) => Number(x.key)));
    await conn.commit();
    const lastNo = accs.reduce((m, a) => (a.accession_no > m ? a.accession_no : m), 0);
    return { records: saved, batch, counterAfter: lastNo ? lastNo + 1 : null };
  } catch (e) {
    await conn.rollback();
    if (dupAccession(e)) throw raceError();
    if (dupRfid(e)) throw rfidRaceError();
    throw e;
  } finally {
    conn.release();
  }
}

export async function getBook(key) {
  const id = Number(key);
  if (!Number.isInteger(id) || id <= 0) return null;
  const [rows] = await pool.query('SELECT * FROM books WHERE id = ?', [id]);
  return rows[0] ? rowToRecord(rows[0]) : null;
}

/**
 * The accession number was written to this tag: the tag becomes the book's tag (replacing a different one) and is marked
 * programmed and verified (it was read back). Throws { code: 'RFID_TAKEN' } when another book has the tag.
 */
/**
 * The accession number was written to `tag` and read back: the tag becomes this book's tag.
 * A tag that was still linked to another book was overwritten with this book's number, so it is taken off that
 * book (its tag is cleared, and both records' history say where the tag went). Returns [{ key, acc }] taken from.
 */
export async function markTagWritten(key, tag, { oldTag = null, acc = null, by = null } = {}) {
  const now = new Date();
  const id = Number(key);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [others] = await conn.query('SELECT id, accession FROM books WHERE rfid = ? AND id <> ? FOR UPDATE', [tag, id]);
    for (const o of others) {
      await conn.query('UPDATE books SET rfid = NULL, rfid_pasted_at = NULL, rfid_programmed_at = NULL, rfid_verified_at = NULL WHERE id = ?', [o.id]);
      await conn.query('INSERT INTO book_edit_log SET ?', [{ book_id: o.id, accession: o.accession, action: 'update', changed_by: by, new_values: JSON.stringify({ rfid: null, oldRfid: tag, tagRewrittenFor: acc }) }]);
    }
    await conn.query('UPDATE books SET rfid = ?, rfid_pasted_at = IF(rfid <=> ?, COALESCE(rfid_pasted_at, ?), ?), rfid_programmed_at = ?, rfid_verified_at = ? WHERE id = ?',
      [tag, tag, now, now, now, now, id]);
    // A different tag replaced the old one, or the tag came from another book: keep it in the record's history
    if ((oldTag && oldTag !== tag) || others.length) {
      await conn.query('INSERT INTO book_edit_log SET ?', [{ book_id: id, accession: acc, action: 'update', changed_by: by, new_values: JSON.stringify({ rfid: tag, oldRfid: oldTag, accessionWrittenToTag: true, ...(others.length ? { tagTakenFrom: others.map((o) => o.accession || `#${o.id}`) } : {}) }) }]);
    }
    await conn.commit();
    return others.map((o) => ({ key: String(o.id), acc: o.accession || '' }));
  } catch (e) {
    await conn.rollback();
    if (dupRfid(e)) throw rfidRaceError();
    throw e;
  } finally { conn.release(); }
}

/** Copies saved together: [{ key, acc }] in copy order. */
export async function batchMembers(batch) {
  const [rows] = await pool.query('SELECT id, accession FROM books WHERE batch_id = ? ORDER BY copy_no', [batch]);
  return rows.map((r) => ({ key: String(r.id), acc: r.accession || '' }));
}

/**
 * Updates one record, or every copy in its batch. Logs old and new values.
 * accessionPlan (optional) changes the accession of the main record only (each copy has its own number).
 * rfid (optional) changes the RFID tag of the main record only: a tag number, or null to remove it.
 */
export async function updateBooks({ keys, mainKey, fields, isbn13, result, ignore, changedBy, accessionPlan, fmt, rfid }) {
  await ensureColumnsFor(fields); // before the transaction: ALTER TABLE would commit it
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const cols = recordToColumns(fields);
    for (const key of keys) {
      const [[old]] = await conn.query('SELECT * FROM books WHERE id = ? FOR UPDATE', [Number(key)]);
      if (!old) continue;
      // Keep values of custom fields the admin has since removed from the form (they are not sent any more)
      const custom_fields = JSON.stringify({ ...parseJson(old.custom_fields, {}), ...JSON.parse(cols.custom_fields) });
      const change = { ...cols, custom_fields, isbn13: isbn13 || null, spell_ignore: JSON.stringify(ignore || []), result_label: result.label, result_tone: result.tone };
      if (accessionPlan && key === mainKey) Object.assign(change, (await allocate(conn, accessionPlan, 1, fmt, [Number(key)]))[0]);
      const tagChanged = rfid !== undefined && key === mainKey && (rfid || null) !== (old.rfid || null);
      if (tagChanged) {
        const now = rfid ? new Date() : null;
        Object.assign(change, { rfid: rfid || null, rfid_pasted_at: now, rfid_verified_at: now });
      }
      await conn.query('UPDATE books SET ? WHERE id = ?', [change, Number(key)]);
      await conn.query('INSERT INTO book_edit_log SET ?', [{
        book_id: Number(key), accession: change.accession !== undefined ? change.accession : old.accession, action: 'update', changed_by: changedBy,
        old_values: JSON.stringify(rowToRecord(old).fields),
        new_values: JSON.stringify({ ...fields, ...(change.accession !== undefined ? { accession: change.accession } : {}), ...(tagChanged ? { rfid: rfid || '' } : {}) }),
      }]);
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    if (dupAccession(e)) throw raceError();
    if (dupRfid(e)) throw rfidRaceError();
    throw e;
  } finally {
    conn.release();
  }
}

/** An operator's records, newest first. range = { from, to } (YYYY-MM-DD, library time), either may be empty. */
export async function listBooks(operatorId, limit = 500, range = {}) {
  const where = ['operator_id = ?'];
  const params = [operatorId];
  if (range.from) { where.push(`${sqlLocalDate('created_at')} >= ?`); params.push(range.from); }
  if (range.to) { where.push(`${sqlLocalDate('created_at')} <= ?`); params.push(range.to); }
  const [rows] = await pool.query(`SELECT * FROM books WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`, [...params, limit]);
  return rows.map(rowToRecord);
}

export async function countToday(operatorId) {
  const [[r]] = await pool.query('SELECT COUNT(*) n FROM books WHERE operator_id = ? AND DATE(created_at) = CURDATE()', [operatorId]);
  return r.n;
}

/** Saved records that could be duplicates: same ISBN, or same title + author + edition. */
export async function findSimilar({ isbn13, title, author, edition }) {
  const [rows] = await pool.query(
    `SELECT id, accession, isbn13 AS isbn, title, author, edition FROM books
     WHERE (? IS NOT NULL AND isbn13 = ?) OR (title = ? AND author = ? AND IFNULL(edition, '') = ?)
     ORDER BY id LIMIT 20`,
    [isbn13 || null, isbn13 || null, title || '', author || '', edition || ''],
  );
  return rows.map((r) => ({ key: String(r.id), acc: r.accession || 'without accession number', isbn: r.isbn, title: r.title, author: r.author, edition: r.edition }));
}

/** Removes a book image that was kept for a save that did not happen (nothing points to it yet). */
export async function deleteImage(id) {
  await pool.query('DELETE FROM book_images WHERE id = ? AND NOT EXISTS (SELECT 1 FROM books WHERE cover_image_id = ?)', [id, id]);
}

/** Sets the cover image of some records (null = no image). */
export async function setCover(keys, imageId) {
  if (!keys.length) return;
  await pool.query('UPDATE books SET cover_image_id = ? WHERE id IN (?)', [imageId, keys.map(Number)]);
}

/** First saved record with this ISBN (fills the form for a second copy). */
export async function firstByIsbn13(isbn13) {
  const [rows] = await pool.query('SELECT * FROM books WHERE isbn13 = ? ORDER BY id LIMIT 1', [isbn13]);
  return rows[0] ? rowToRecord(rows[0]) : null;
}

/* ---------------- Drafts ---------------- */
const draftRecord = (r) => {
  const fields = parseJson(r.fields, {});
  return {
    key: `D-${r.id}`, acc: '', batch: null, copy: 1, copies: r.copies, operator: r.operator_id, fields, ignore: parseJson(r.spell_ignore, []),
    title: fields.title || '(untitled draft)', isbn: fields.isbn || '', author: fields.author || '', edition: fields.edition || '',
    result: { label: 'Draft', tone: 'gray' }, draft: true, createdAt: r.created_at, updatedAt: r.updated_at, coverImageId: r.cover_image_id || null,
  };
};
const draftNo = (id) => Number(String(id).replace(/^D-/, '')) || 0;

export async function saveDraft({ draftId, operatorId, fields, copies, ignore, coverImageId }) {
  const values = { operator_id: operatorId, copies, fields: JSON.stringify(fields), spell_ignore: JSON.stringify(ignore || []) };
  if (coverImageId !== undefined) values.cover_image_id = coverImageId;
  const id = draftNo(draftId);
  if (id) {
    const [r] = await pool.query('UPDATE book_drafts SET ? WHERE id = ? AND operator_id = ?', [values, id, operatorId]);
    if (r.affectedRows) return getDraft(`D-${id}`, operatorId);
  }
  const [r] = await pool.query('INSERT INTO book_drafts SET ?', [values]);
  return getDraft(`D-${r.insertId}`, operatorId);
}
export async function getDraft(draftId, operatorId) {
  const [rows] = await pool.query('SELECT * FROM book_drafts WHERE id = ? AND operator_id = ?', [draftNo(draftId), operatorId]);
  return rows[0] ? draftRecord(rows[0]) : null;
}
export async function listDrafts(operatorId) {
  const [rows] = await pool.query('SELECT * FROM book_drafts WHERE operator_id = ? ORDER BY id DESC', [operatorId]);
  return rows.map(draftRecord);
}
export async function deleteDraft(draftId, operatorId) {
  await pool.query('DELETE FROM book_drafts WHERE id = ? AND operator_id = ?', [draftNo(draftId), operatorId]);
}

/* ---------------- RFID tag writing, per operator login ---------------- */
// Only operators with a reader on their PC are given it (Settings > RFID reader). Read on every tag request,
// so kept for 30 s; a change by the admin clears it at once.
const tagWriters = new Map(); // user code -> { on, at }
export async function canWriteTags(code) {
  const c = tagWriters.get(code);
  if (c && Date.now() - c.at < 30000) return c.on;
  const [rows] = await pool.query('SELECT tag_writing FROM operators WHERE user_code = ?', [code]);
  const on = !!rows[0]?.tag_writing;
  tagWriters.set(code, { on, at: Date.now() });
  return on;
}
export async function setTagWriting(code, on) {
  const [r] = await pool.query('UPDATE operators SET tag_writing = ? WHERE user_code = ?', [on ? 1 : 0, code]);
  tagWriters.delete(code);
  return r.affectedRows > 0;
}

/* ---------------- Form settings ---------------- */
export async function loadFormConfig() {
  const [rows] = await pool.query('SELECT config FROM form_config WHERE id = 1');
  return rows[0] ? parseJson(rows[0].config, null) : null;
}
export async function saveFormConfig(config) {
  // A field just added in Settings gets its column in `books` now, once
  await ensureCustomColumns((config.fields || []).map((f) => f.key));
  await pool.query(
    'INSERT INTO form_config (id, config, version, updated_by) VALUES (1, ?, ?, ?) ON DUPLICATE KEY UPDATE config = VALUES(config), version = VALUES(version), updated_by = VALUES(updated_by)',
    [JSON.stringify(config), config.version || 1, config.updatedBy || null],
  );
}
