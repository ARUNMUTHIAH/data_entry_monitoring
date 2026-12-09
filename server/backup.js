// Database backups: a complete copy of every table (and view) as a plain MySQL dump file (.sql, the format
// mysqldump writes), made by the app itself (no mysqldump needed). Made by the admin ("Back up now") or automatically on a schedule
// (Settings > Backups). Files are kept in the folder chosen there (default server/storage/backups, or BACKUP_DIR); automatic ones beyond the number
// to keep are removed, the oldest first. Manual backups are kept until the admin deletes them.
//
// Restore (by a technician): mysql -h <host> -u <user> -p <database> < backup-….sql
// Backups made before .sql files were compressed (.sql.gz): gunzip -c backup-….sql.gz | mysql …
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { db } from './db.js';
import { appSetting, saveAppSetting } from './appSettings.js';
import { localDate, localToDate, addDays, weekdayOf, TZ } from './time.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || path.join(here, 'storage', 'backups'));
/** The folder backups are saved in: the one chosen in Settings > Backups, or the default. */
export const backupDir = () => (appSetting('backup').folder ? path.resolve(appSetting('backup').folder) : DEFAULT_BACKUP_DIR);
// .sql files; older compressed .sql.gz backups are still listed. New names end with a random part, so a backup's address cannot be guessed; older names without it are still listed
const NAME = /^backup-(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})-(manual|auto)(?:-[a-f0-9]{12})?\.sql(?:\.gz)?$/;
// The folder this app's web pages are served from: a backup there could be downloaded by anyone
const WEB_DIST = path.resolve(here, '..', 'client', 'dist');
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

let running = null; // { kind, by, startedAt } while a backup is being written
let lastResult = null; // { ok, at, kind, file?, error? } of the last backup since the server started

/* ---------------- Writing a backup ---------------- */
const ident = (n) => `\`${String(n).replace(/`/g, '``')}\``;
/** One value as SQL. JSON columns come back as objects; dates are read as text so they are written exactly. */
function sqlValue(conn, v) {
  if (v === null || v === undefined) return 'NULL';
  if (Buffer.isBuffer(v)) return v.length ? `0x${v.toString('hex')}` : "''";
  if (typeof v === 'object' && !(v instanceof Date)) return conn.escape(JSON.stringify(v));
  return conn.escape(v);
}

async function writeDump(file) {
  const conn = await db().getConnection();
  // Readable by the server's own user only: the dump holds every login's password hash and all personal data
  const out = fs.createWriteStream(file, { mode: 0o600, encoding: 'utf8' });
  const write = async (text) => { if (!out.write(text)) await once(out, 'drain'); };
  let tables = 0; let rows = 0;
  try {
    const [[{ name, version }]] = await conn.query('SELECT DATABASE() name, VERSION() version');
    // The same header and session settings mysqldump writes, so the file loads in mysql, MySQL Workbench or phpMyAdmin
    await write(`-- MySQL dump made by 2CQR Data Entry Monitor\n--\n-- Host: ${conn.connection.config?.host || 'localhost'}    Database: ${name}\n`
      + `-- ------------------------------------------------------\n-- Server version\t${version}\n-- Made ${new Date().toISOString()} (UTC)\n`
      + '-- Restore: mysql -u <user> -p <database> < <file>\n\n'
      + '/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;\n'
      + '/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;\n'
      + '/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;\n'
      + '/*!50503 SET NAMES utf8mb4 */;\n'
      + '/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;\n'
      + "/*!40103 SET TIME_ZONE='+00:00' */;\n"
      + '/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;\n'
      + '/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;\n'
      + "/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;\n"
      + '/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;\n\n');
    const [list] = await conn.query('SHOW FULL TABLES');
    const key = Object.keys(list[0] || {}).find((k) => k.startsWith('Tables_in_'));
    const baseTables = list.filter((t) => t.Table_type === 'BASE TABLE').map((t) => t[key]);
    const views = list.filter((t) => t.Table_type === 'VIEW').map((t) => t[key]);
    for (const t of baseTables) {
      const [[c]] = await conn.query(`SHOW CREATE TABLE ${ident(t)}`);
      await write(`--\n-- Table structure for table ${ident(t)}\n--\n\nDROP TABLE IF EXISTS ${ident(t)};\n/*!40101 SET @saved_cs_client = @@character_set_client */;\n/*!50503 SET character_set_client = utf8mb4 */;\n${c['Create Table']};\n/*!40101 SET character_set_client = @saved_cs_client */;\n\n`
        + `--\n-- Dumping data for table ${ident(t)}\n--\n\nLOCK TABLES ${ident(t)} WRITE;\n/*!40000 ALTER TABLE ${ident(t)} DISABLE KEYS */;\n`);
      // Columns the database computes itself (generated) cannot be inserted; the column list keeps the rest in order
      const [colRows] = await conn.query(
        "SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND EXTRA NOT LIKE '%GENERATED%' ORDER BY ORDINAL_POSITION", [t]);
      const cols = colRows.map((r) => ident(r.c)).join(', ');
      // Rows are streamed (the book images can be large) and written in INSERTs of about 1 MB
      const stream = conn.connection.query({ sql: `SELECT ${cols} FROM ${ident(t)}`, dateStrings: true }).stream({ highWaterMark: 50 });
      let batch = []; let size = 0;
      const flush = async () => {
        if (!batch.length) return;
        await write(`INSERT INTO ${ident(t)} (${cols}) VALUES\n${batch.join(',\n')};\n`);
        batch = []; size = 0;
      };
      for await (const r of stream) {
        const line = `(${Object.values(r).map((v) => sqlValue(conn, v)).join(',')})`;
        batch.push(line); size += line.length; rows += 1;
        if (size > 1024 * 1024 || batch.length >= 500) await flush();
      }
      await flush();
      await write(`/*!40000 ALTER TABLE ${ident(t)} ENABLE KEYS */;\nUNLOCK TABLES;\n\n`);
      tables += 1;
    }
    for (const v of views) {
      const [[c]] = await conn.query(`SHOW CREATE VIEW ${ident(v)}`);
      // Without DEFINER, so the view can be made again by any user that restores the backup
      const sql = String(c['Create View']).replace(/\sDEFINER=`[^`]*`@`[^`]*`/, '').replace(/^CREATE\s/, 'CREATE OR REPLACE ');
      await write(`--\n-- View ${ident(v)}\n--\n\nDROP TABLE IF EXISTS ${ident(v)};\n${sql};\n\n`);
    }
    await write('/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;\n'
      + '/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;\n'
      + '/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;\n'
      + '/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;\n'
      + '/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;\n'
      + '/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;\n'
      + '/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;\n'
      + '/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;\n\n'
      + `-- Dump completed on ${new Date().toISOString()}\n`);
    out.end();
    await once(out, 'finish');
    return { tables, views: views.length, rows };
  } catch (e) {
    out.destroy();
    throw e;
  } finally { conn.release(); }
}

const stamp = (d = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}_${p.hour}-${p.minute}-${p.second}`;
};

/** Makes a backup now. kind: 'manual' | 'auto'. Resolves { file, size, tables, rows }; only one runs at a time. */
export async function runBackup(kind, user) {
  if (running) throw bad('A backup is already being made. Wait for it to finish.', 409);
  running = { kind, by: user?.name || 'Automatic', startedAt: new Date().toISOString() };
  const BACKUP_DIR = backupDir();
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  const name = `backup-${stamp()}-${kind}-${crypto.randomBytes(6).toString('hex')}.sql`;
  const tmp = path.join(BACKUP_DIR, `${name}.part`);
  const t0 = Date.now();
  try {
    const info = await writeDump(tmp);
    fs.renameSync(tmp, path.join(BACKUP_DIR, name));
    const size = fs.statSync(path.join(BACKUP_DIR, name)).size;
    lastResult = { ok: true, at: new Date().toISOString(), kind, file: name, size, seconds: Math.round((Date.now() - t0) / 1000), ...info };
    await logAudit(user, 'backup.create', name, { kind, size, ...info });
    if (kind === 'auto') prune();
    console.log(`Backup ${name}: ${info.tables} tables, ${info.rows} rows, ${(size / 1048576).toFixed(1)} MB in ${lastResult.seconds} s`);
    return lastResult;
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    lastResult = { ok: false, at: new Date().toISOString(), kind, error: e.code || e.message };
    console.error('Backup failed:', e);
    throw bad(`The backup could not be made: ${e.code || e.message}`, 500);
  } finally { running = null; }
}

const logAudit = (user, action, id, value) => db().query('INSERT INTO audit_log SET ?', [{
  user_code: user?.id || null, action, entity: 'backup', entity_id: id, old_value: null, new_value: JSON.stringify(value),
}]).catch((e) => console.error('Audit:', e.message));

/* ---------------- Listing, download, delete ---------------- */
export function listBackups() {
  const BACKUP_DIR = backupDir();
  let names = [];
  try { names = fs.readdirSync(BACKUP_DIR); } catch { return []; }
  return names.filter((n) => NAME.test(n)).map((n) => {
    const st = fs.statSync(path.join(BACKUP_DIR, n));
    const [, date, hh, mm] = n.match(NAME);
    return { name: n, kind: n.match(NAME)[5], size: st.size, date, time: `${hh}:${mm}`, created: st.mtime.toISOString() };
  }).sort((a, b) => b.name.localeCompare(a.name));
}

/** The full path of a backup file, only for names the app makes (never a path from outside the backup folder). */
export function backupPath(name) {
  const n = String(name || '');
  if (!NAME.test(n)) throw bad('Backup not found.', 404);
  const BACKUP_DIR = backupDir();
  const p = path.join(BACKUP_DIR, n);
  if (path.dirname(p) !== BACKUP_DIR || !fs.existsSync(p)) throw bad('Backup not found.', 404);
  return p;
}

export async function deleteBackup(name, user) {
  const p = backupPath(name);
  fs.rmSync(p);
  await logAudit(user, 'backup.delete', name, {});
}

/** Automatic backups beyond the number to keep are removed, the oldest first. */
function prune() {
  const keep = Math.max(1, Number(appSetting('backup').keep) || 14);
  const autos = listBackups().filter((b) => b.kind === 'auto');
  for (const b of autos.slice(keep)) {
    try { fs.rmSync(path.join(backupDir(), b.name)); console.log(`Old automatic backup removed: ${b.name}`); } catch (e) { console.error('Backup cleanup:', e.message); }
  }
}

/* ---------------- Schedule ---------------- */
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The planned time of the last automatic backup at or before `now` (a Date), or null when off. */
function lastPlanned(s, now = new Date()) {
  if (!s.auto) return null;
  let day = localDate(now);
  for (let i = 0; i < 8; i++) {
    const at = localToDate(day, s.time);
    if (at <= now && (s.frequency === 'daily' || weekdayOf(day) === s.weekday)) return at;
    day = addDays(day, -1);
  }
  return null;
}
/** The next planned automatic backup after now. */
function nextPlanned(s, now = new Date()) {
  if (!s.auto) return null;
  let day = localDate(now);
  for (let i = 0; i < 9; i++) {
    const at = localToDate(day, s.time);
    if (at > now && (s.frequency === 'daily' || weekdayOf(day) === s.weekday)) return at;
    day = addDays(day, 1);
  }
  return null;
}

/** Runs every minute: makes the automatic backup when one is due (also one missed while the server was off). */
export async function backupTick() {
  const s = appSetting('backup');
  const due = lastPlanned(s);
  if (!due || running) return;
  // Done already when an automatic backup was written at or after the planned time
  const lastAuto = listBackups().find((b) => b.kind === 'auto');
  if (lastAuto && new Date(lastAuto.created) >= due) return;
  // Not again right after a failure: wait an hour before trying the same planned time again
  if (lastResult && !lastResult.ok && lastResult.kind === 'auto' && Date.now() - new Date(lastResult.at) < 3600 * 1000) return;
  try { await runBackup('auto', null); } catch { /* logged in runBackup */ }
}

export function backupOverview() {
  const s = appSetting('backup');
  const files = listBackups();
  const next = nextPlanned(s);
  return {
    settings: s, files, running, last: lastResult,
    next: next ? next.toISOString() : null,
    folder: backupDir(), defaultFolder: DEFAULT_BACKUP_DIR,
    totalSize: files.reduce((n, f) => n + f.size, 0),
  };
}

/** A folder on the server for backups: a full path, made if missing, that the app can write to. Returns it resolved. */
function checkFolder(raw) {
  if (!path.isAbsolute(raw)) throw bad('Backup folder: give the full path on the server, e.g. D:\\Backups.');
  const dir = path.resolve(raw);
  // Not in a system folder: the server may run with full rights (e.g. as root), so "it can be written" is not enough
  const low = dir.replace(/\\/g, '/').toLowerCase();
  const SYSTEM = ['/root', '/etc', '/proc', '/sys', '/dev', '/bin', '/sbin', '/usr', '/lib', '/lib64', '/boot', '/run', '/var/lib', '/var/run', 'c:/windows', 'c:/program files', 'c:/program files (x86)', 'c:/programdata'];
  if (low === '/' || /^[a-z]:\/?$/.test(low) || SYSTEM.some((x) => low === x || low.startsWith(`${x}/`))) {
    throw bad(`Backup folder: ${dir} is a system folder. Choose a folder for data, e.g. /var/backups/dataentry or D:\\Backups.`);
  }
  // Not where a web server shows files to the public (this app's pages, or a common web root)
  const web = WEB_DIST.replace(/\\/g, '/').toLowerCase();
  const PUBLIC = [web, '/var/www/html/dataentry_frontend', 'c:/inetpub/wwwroot', '/usr/share/nginx/html'];
  if (PUBLIC.some((x) => low === x || low.startsWith(`${x}/`)) || /(^|\/)(dist|public|public_html|htdocs|wwwroot)(\/|$)/.test(low)) {
    throw bad(`Backup folder: ${dir} looks like a folder a web site is served from, where anyone could download it. Choose a private folder, e.g. /var/backups/dataentry or D:\\Backups.`);
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    const test = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(test, 'ok'); fs.rmSync(test);
  } catch (e) { throw bad(`Backup folder: cannot save in ${dir} (${e.code || e.message}).`); }
  return dir;
}

export async function saveBackupSettings(body = {}, user) {
  const s = {
    auto: body.auto === true,
    frequency: body.frequency === 'weekly' ? 'weekly' : 'daily',
    time: String(body.time || ''),
    weekday: String(body.weekday || 'Sun'),
    keep: Number(body.keep),
    folder: String(body.folder ?? appSetting('backup').folder ?? '').trim(),
  };
  if (body.frequency && !['daily', 'weekly'].includes(body.frequency)) throw bad('Choose every day or every week.');
  if (!TIME.test(s.time)) throw bad('Time: choose a time such as 21:00.');
  if (!WEEKDAYS.includes(s.weekday)) throw bad('Choose the day of the week.');
  if (!Number.isInteger(s.keep) || s.keep < 1 || s.keep > 365) throw bad('Keep: a whole number of backups from 1 to 365.');
  if (s.folder) s.folder = checkFolder(s.folder);
  const saved = await saveAppSetting('backup', s, user?.id);
  await logAudit(user, 'backup.settings', null, saved);
  prune();
  return saved;
}
