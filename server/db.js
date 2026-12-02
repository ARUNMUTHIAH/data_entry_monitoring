// MySQL storage for book records, drafts, accession numbers and the admin's form settings.
// Connection details come from server/.env (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { formatAccession } from '../shared/accession.js';
import { sqlLocalDate } from './time.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(here, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const DB_NAME = process.env.DB_NAME || 'data_entry_monitor';
if (!/^[A-Za-z0-9_]+$/.test(DB_NAME)) throw new Error('DB_NAME may only contain letters, digits and _');
const base = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  charset: 'utf8mb4',
  connectTimeout: 10000,
  timezone: 'Z', // dates are stored in UTC and shown in local time by the app
  dateStrings: ['DATE'], // DATE columns (work days, project start) come back as 'YYYY-MM-DD'
};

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
        await conn.query(`ALTER TABLE books ADD COLUMN \`${k}\` TEXT NULL`);
      } catch (e) {
        if (e.code !== 'ER_DUP_FIELDNAME') throw e; // added at the same moment elsewhere: fine
      }
      const jpath = `$."${k}"`;
      await conn.query(
        `UPDATE books SET \`${k}\` = NULLIF(JSON_UNQUOTE(JSON_EXTRACT(custom_fields, ?)), '') WHERE \`${k}\` IS NULL AND JSON_CONTAINS_PATH(custom_fields, 'one', ?)`,
        [jpath, jpath],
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

/** Creates the database and tables if they are missing (same statements as schema.sql), after bringing old tables up to date. */
export async function initDb() {
  const admin = await mysql.createConnection({ ...base, multipleStatements: true });
  try {
    await admin.query(`CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await admin.query(`USE \`${DB_NAME}\``);
    await migrate(admin);
    const sql = fs.readFileSync(path.join(here, 'schema.sql'), 'utf8')
      .replace(/--.*$/gm, '')
      .replaceAll('data_entry_monitor', DB_NAME);
    await admin.query(sql);
    // A new database gets its starting data once (seed.sql); after that everything is changed in the app
    const [[{ n }]] = await admin.query('SELECT COUNT(*) n FROM projects');
    if (!n) {
      const pw = process.env.INITIAL_ADMIN_PASSWORD;
      if (!pw || pw.length < 6) throw new Error('New database: set INITIAL_ADMIN_PASSWORD (6 or more characters) in server/.env for the first "admin" login.');
      await admin.query(fs.readFileSync(path.join(here, 'seed.sql'), 'utf8').replace(/--.*$/gm, ''));
      const { hashPassword } = await import('./auth.js');
      await admin.query("UPDATE users SET password_hash = ? WHERE username = 'admin'", [hashPassword(pw)]);
      console.log('New database: starting data added. Log in as "admin" with INITIAL_ADMIN_PASSWORD.');
    }
    await migrateAfter(admin);
  } finally { await admin.end(); }
  // The database is on another server (each round trip ~0.2 s): keep connections open instead of reconnecting
  // after a minute idle (a new connection costs several round trips), and keep them alive through firewalls.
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
  return DB_NAME;
}

/** Changes made after the first version of the tables. Each step checks first, so it is safe to run every start. */
async function migrate(c) {
  const has = async (table, column) => {
    const [[r]] = await c.query('SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND (? IS NULL OR COLUMN_NAME = ?)', [table, column, column]);
    return r.n > 0;
  };
  // Accession may be empty ("none yet"), has a prefix/suffix, and its number part is kept for counting
  if (await has('books', null) && !(await has('books', 'accession_no'))) {
    await c.query('ALTER TABLE books MODIFY accession VARCHAR(40) NULL, ADD COLUMN accession_no INT UNSIGNED NULL AFTER accession, ADD KEY ix_books_accno (accession_no)');
    await c.query("UPDATE books SET accession_no = CAST(accession AS UNSIGNED) WHERE accession REGEXP '^[0-9]{1,9}$'");
  }
  if (await has('book_edit_log', null) && !(await has('book_edit_log', 'book_id'))) {
    await c.query('ALTER TABLE book_edit_log ADD COLUMN book_id BIGINT UNSIGNED NULL AFTER id, MODIFY accession VARCHAR(40) NULL, ADD KEY ix_log_book (book_id)');
    await c.query('UPDATE book_edit_log l JOIN books b ON b.accession = l.accession SET l.book_id = b.id');
  }
  if (await has('operator_events', null)) await c.query('ALTER TABLE operator_events MODIFY accession VARCHAR(40) NULL');
  // Review tables now point to books by id. They were not used before this change; rebuild them only while empty.
  const old = [];
  for (const t of ['reviews', 'send_backs', 'ddc_decisions', 'book_flags']) if (await has(t, 'accession')) old.push(t);
  if (old.length) {
    for (const t of old) {
      const [[r]] = await c.query(`SELECT COUNT(*) n FROM \`${t}\``);
      if (r.n > 0) throw new Error(`Table ${t} has data in the old layout. Move it to book_id by hand before starting.`);
    }
    await c.query('DROP VIEW IF EXISTS v_review_queue');
    for (const t of ['reviews', 'send_backs', 'ddc_decisions', 'book_flags']) if (old.includes(t)) await c.query(`DROP TABLE \`${t}\``);
  }
}

/**
 * Changes that need the tables of schema.sql (contractors) to exist first. Safe to run every start.
 * - operators: work basis (through a contractor / own contract / staff) and own pay terms
 * - attendance_days: last keyboard / mouse activity, for the automatic break
 * - settings: auto break wording, full / half day hours for day rates
 */
async function migrateAfter(c) {
  const has = async (table, column) => {
    const [[r]] = await c.query('SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return r.n > 0;
  };
  if (!(await has('operators', 'engagement'))) {
    await c.query(`ALTER TABLE operators
      ADD COLUMN engagement ENUM('contractor','freelance','staff') NOT NULL DEFAULT 'contractor',
      ADD COLUMN contractor_id INT UNSIGNED NULL,
      ADD COLUMN pay_type ENUM('per_book','per_day','per_hour') NULL,
      ADD COLUMN pay_rate DECIMAL(10,2) NULL,
      ADD CONSTRAINT fk_operators_contractor FOREIGN KEY (contractor_id) REFERENCES contractors (id)`);
  }
  // Project-based pay (a fixed amount for the whole project) and the contractor's details
  const [[pt]] = await c.query("SELECT COLUMN_TYPE t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operators' AND COLUMN_NAME = 'pay_type'");
  if (pt && !String(pt.t).includes("'project'")) {
    await c.query("ALTER TABLE operators MODIFY pay_type ENUM('per_book','per_day','per_hour','project') NULL");
    await c.query("ALTER TABLE contractors MODIFY pay_type ENUM('per_book','per_day','per_hour','project') NOT NULL DEFAULT 'per_book'");
  }
  if (!(await has('contractors', 'company'))) {
    await c.query(`ALTER TABLE contractors
      ADD COLUMN company VARCHAR(150) NULL AFTER phone, ADD COLUMN email VARCHAR(150) NULL AFTER company,
      ADD COLUMN address VARCHAR(400) NULL AFTER email, ADD COLUMN gstin VARCHAR(15) NULL AFTER address,
      ADD COLUMN pan VARCHAR(10) NULL AFTER gstin, ADD COLUMN bank_account VARCHAR(30) NULL AFTER pan, ADD COLUMN ifsc VARCHAR(11) NULL AFTER bank_account`);
  }
  // Referred by office staff, and the work a person does (data entry / RFID tagging / both)
  const [[eg]] = await c.query("SELECT COLUMN_TYPE t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operators' AND COLUMN_NAME = 'engagement'");
  if (eg && !String(eg.t).includes("'referral'")) await c.query("ALTER TABLE operators MODIFY engagement ENUM('contractor','referral','freelance','staff') NOT NULL DEFAULT 'contractor'");
  if (!(await has('operators', 'referred_by'))) {
    await c.query("ALTER TABLE operators ADD COLUMN referred_by VARCHAR(120) NULL AFTER contractor_id, ADD COLUMN work_role ENUM('entry','tagging','both') NOT NULL DEFAULT 'entry' AFTER referred_by");
  }
  // Book cover images (book_images is created by schema.sql)
  if (!(await has('books', 'cover_image_id'))) {
    await c.query('ALTER TABLE books ADD COLUMN cover_image_id BIGINT UNSIGNED NULL AFTER supplier, ADD CONSTRAINT fk_books_cover FOREIGN KEY (cover_image_id) REFERENCES book_images (id)');
  }
  if (!(await has('book_drafts', 'cover_image_id'))) await c.query('ALTER TABLE book_drafts ADD COLUMN cover_image_id BIGINT UNSIGNED NULL AFTER spell_ignore');
  // Classification scheme of the class number (DDC, LCC, UDC, CC)
  if (!(await has('books', 'class_scheme'))) {
    await c.query("ALTER TABLE books ADD COLUMN class_scheme VARCHAR(5) NULL AFTER keywords");
  }
  // Physical copy: with / without CD, CD number, damaged, withdrawn
  if (!(await has('books', 'has_cd'))) {
    await c.query(`ALTER TABLE books
      ADD COLUMN has_cd TINYINT(1) NULL AFTER supplier, ADD COLUMN cd_number VARCHAR(60) NULL AFTER has_cd,
      ADD COLUMN is_damaged TINYINT(1) NULL AFTER cd_number, ADD COLUMN is_withdrawn TINYINT(1) NULL AFTER is_damaged`);
  }
  // Operator address (optional), and contractor photos (optional; an operator's photo is in user_documents, doc_type 'photo')
  if (!(await has('operators', 'address'))) await c.query('ALTER TABLE operators ADD COLUMN address VARCHAR(400) NULL');
  await c.query(`CREATE TABLE IF NOT EXISTS contractor_photos (
    contractor_id INT UNSIGNED NOT NULL PRIMARY KEY,
    mime_type     VARCHAR(40)  NOT NULL,
    size_bytes    INT UNSIGNED NOT NULL,
    data          MEDIUMBLOB   NOT NULL,
    uploaded_by   VARCHAR(20)  NULL,
    uploaded_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_contractor_photo FOREIGN KEY (contractor_id) REFERENCES contractors (id) ON DELETE CASCADE
  )`);
  if (!(await has('attendance_days', 'last_active_at'))) {
    await c.query('ALTER TABLE attendance_days ADD COLUMN last_active_at DATETIME NULL AFTER idle_seconds');
  }
  // Application settings (auto logout, backups) and the last activity of each login (auto logout when idle)
  await c.query(`CREATE TABLE IF NOT EXISTS app_settings (
    setting_key VARCHAR(40) NOT NULL PRIMARY KEY,
    value       JSON        NOT NULL,
    updated_by  VARCHAR(20) NULL,
    updated_at  DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  if (!(await has('user_sessions', 'last_seen_at'))) {
    await c.query('ALTER TABLE user_sessions ADD COLUMN last_seen_at DATETIME NULL AFTER expires_at');
  }
  // Email reports: the receivers' email addresses, kept with the Gmail sender
  if (!(await has('email_settings', 'receivers'))) {
    await c.query('ALTER TABLE email_settings ADD COLUMN receivers VARCHAR(2000) NULL AFTER from_email');
  }
  const [[p]] = await c.query('SELECT COUNT(*) n FROM projects WHERE id = 1');
  if (p.n) {
    await c.query("UPDATE settings SET label = 'Auto break after no activity for', sub = 'minutes without keyboard or mouse' WHERE project_id = 1 AND setting_key = 'idle' AND label = 'Idle after no save for'");
    await c.query(`INSERT IGNORE INTO settings (project_id, setting_key, label, sub, value, value_type, sort_order) VALUES
      (1, 'full_day_hours', 'Full day (day rate) from', 'working hours', '6', 'number', 6),
      (1, 'half_day_hours', 'Half day (day rate) from', 'working hours', '3', 'number', 7)`);
  }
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

/** Admin: counter value, highest number used, and how many records have no accession yet. */
export async function accessionStatus(fmt) {
  const [[c]] = await pool.query('SELECT next_value FROM accession_counter WHERE id = 1');
  const [[m]] = await pool.query('SELECT MAX(accession_no) mx, SUM(accession IS NULL) none FROM books');
  return { next: c.next_value, nextFormatted: formatAccession(c.next_value, fmt), highestUsed: m.mx || null, withoutAccession: Number(m.none || 0) };
}

/** Admin: set the next number. It cannot go back to or below a number already used, so no duplicate is possible. */
export async function setNextAccession(n) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('SELECT next_value FROM accession_counter WHERE id = 1 FOR UPDATE');
    const [[m]] = await conn.query('SELECT MAX(accession_no) mx FROM books');
    if (m.mx && n <= m.mx) throw Object.assign(new Error(`The next number must be above ${m.mx}, the highest accession number already used.`), { code: 'BAD_NEXT' });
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
    for (let i = 0; i < quantity; i++) {
      const { accession, accession_no } = accs[i];
      const row = {
        ...cols, ...copyOf(i), accession, accession_no, batch_id: batch, copy_no: i + 1, copies: quantity, isbn13: isbn13 || null,
        spell_ignore: JSON.stringify(ignore || []), result_label: result.label, result_tone: result.tone, operator_id: operatorId,
      };
      const [r] = await conn.query('INSERT INTO books SET ?', [row]);
      await conn.query('INSERT INTO book_edit_log SET ?', [{ book_id: r.insertId, accession, action: 'create', changed_by: operatorId, new_values: JSON.stringify(fields) }]);
      saved.push({ key: String(r.insertId), acc: accession || '' });
    }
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
export async function markTagWritten(key, tag, { oldTag = null, acc = null, by = null } = {}) {
  const now = new Date();
  try {
    await pool.query('UPDATE books SET rfid = ?, rfid_pasted_at = IF(rfid <=> ?, COALESCE(rfid_pasted_at, ?), ?), rfid_programmed_at = ?, rfid_verified_at = ? WHERE id = ?',
      [tag, tag, now, now, now, now, Number(key)]);
    // A different tag replaced the old one: keep it in the record's history
    if (oldTag && oldTag !== tag) {
      await pool.query('INSERT INTO book_edit_log SET ?', [{ book_id: Number(key), accession: acc, action: 'update', changed_by: by, new_values: JSON.stringify({ rfid: tag, oldRfid: oldTag, accessionWrittenToTag: true }) }]);
    }
  } catch (e) {
    if (dupRfid(e)) throw rfidRaceError();
    throw e;
  }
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
