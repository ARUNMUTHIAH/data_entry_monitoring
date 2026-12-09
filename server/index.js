import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runChecks } from './checks.js';
import { getConfig, saveConfig, resetConfig, sanitizeConfig, initFormConfig, validateConfig, addFieldOption } from './formConfig.js';
import { validateQuantity } from '../shared/formRules.js';
import { lookupIsbn, isbnValid, toIsbn13, cleanIsbn } from './isbnLookup.js';
import * as store from './db.js';
import { accessionSettings, parseAccession, validateAccessionSettings, accessionRange } from '../shared/accession.js';
import { cleanTag, tagProblem } from '../shared/rfid.js';
import { derivedNumbers } from '../shared/classification.js';
import { loadRefData, enabledChecks } from './refdata.js';
import { verifyLogin, createSession, sessionUser, endSession } from './auth.js';
import { getProject, startShift, endShift, sweepAttendance, breakNow } from './shift.js';
import { afterSave, planNewSave, writeNewSaveRows, logSaveEvent, operatorRftOf } from './workflow.js';
import { timeLabel, localDate } from './time.js';
import { registerOperatorRoutes, sentBackEditable } from './operatorApi.js';
import { listMasters, saveMaster } from './masters.js';
import { problemFields, spotCheckEditable } from '../shared/sendBack.js';
import { registerAdminRoutes } from './adminApi.js';
import { resolveCover, sendImage } from './bookImages.js';
import { emailTick } from './emailReports.js';
import { loadAppSettings, appSetting, saveAppSetting, idleLogoutMinutes } from './appSettings.js';
import { backupOverview, runBackup, backupPath, deleteBackup, saveBackupSettings, backupTick } from './backup.js';
import { securityHeaders, permissionsPolicy, noStore, corsOptions, csrfGuard, loginBlocked, loginFailed, loginSucceeded, errorHandler, serverErrorRef, parseQuery, textList } from './security.js';
import { installSecureChannel, createTicket } from './secureChannel.js';
import { registerDbSettingsRoutes, registerAdminDbSettingsRoutes, dbState } from './dbSettings.js';
import { captureConsoleAndCrashes, requestLogger, initAppLog, appLogOffline, pruneAppLog, logInfo, logWarn, log, reqInfo } from './appLog.js';

// System log (table app_logs): console errors / warnings and crashes go there too
captureConsoleAndCrashes();

const app = express();
app.disable('x-powered-by');
// Query strings give plain text only (no nested objects or arrays from ?a[b]=1)
app.set('query parser', parseQuery);
// Behind a reverse proxy (IIS, Nginx, load balancer): use the client's address and https from its headers
if (process.env.TRUST_PROXY) app.set('trust proxy', /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY);
app.use(securityHeaders());
app.use(permissionsPolicy);
app.use('/api', cors(corsOptions), noStore, csrfGuard);
// Every API request and answer is encrypted (server/secureChannel.js); plain API calls are refused
installSecureChannel(app);
// System log: every change, every refused or failed request and every slow one (after the channel: real address and status)
app.use(requestLogger);
// Request bodies are read and size-limited by the secure channel (8 MB for documents and photos, else 1 MB)

const PORT = process.env.PORT || 4000;

// Wraps async routes: a known problem (err.status) is shown to the user, anything else is logged
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => {
  if (e.status && e.status < 500) { res.locals.errorMessage = e.message; return res.status(e.status).json({ error: e.message }); }
  // Unexpected: logged with a reference; database / internal details are not sent to the browser
  const ref = serverErrorRef(e, req);
  res.status(500).json({ error: `Server error (ref ${ref}). Try again; if it keeps happening, tell the admin.` });
});

/* ---------------- Database settings (gear button on the login page) ---------------- */
// Opens the database with the settings in process.env and loads what the app keeps in memory from it
async function connectDb() {
  const name = await store.initDb();
  await initAppLog();
  await initFormConfig();
  await loadAppSettings();
  await loadRefData();
  dbState.connected = true;
  dbState.error = '';
  console.log(`MySQL connected: ${process.env.DB_HOST}/${name}`);
  logInfo('system', `Database connected: ${process.env.DB_HOST}/${name}`);
}
registerDbSettingsRoutes(app, { wrap, reconnect: connectDb });
// Without a database only the routes above answer
app.use('/api', (_req, res, next) => {
  if (dbState.connected) return next();
  res.status(503).json({ error: 'The app cannot reach its database. An admin can fix the database settings with the gear button on the login page.' });
});

/* ---------------- Auth (users and sessions in MySQL) ---------------- */
// The token travels inside the encrypted request (secureChannel.js puts it in the Authorization header here).
// A file download uses a one-time ticket instead, so the token is never in a link, a log or the browser history.
const tokenOf = (req) => {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') && /^[a-f0-9]{64}$/.test(h.slice(7)) ? h.slice(7) : undefined;
};

app.post('/api/auth/login', wrap(async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) return res.status(401).json({ error: 'Enter your username and password.' });
  if (username.length > 100 || password.length > 200) return res.status(401).json({ error: 'Wrong username or password.' });
  const wait = loginBlocked(username, req.ip);
  if (wait) return res.status(429).json({ error: `Too many wrong passwords. Try again in ${wait} minute${wait === 1 ? '' : 's'}, or ask the admin.` });
  let user;
  try { user = await verifyLogin(username, password); } catch (e) {
    if (e.code) throw e; // a database problem, not a wrong password
    const locked = loginFailed(username, req.ip);
    // Kept in the audit log (never the password typed), so the admin can see guessing
    store.db().query('INSERT INTO audit_log SET ?', [{
      user_code: null, action: locked ? 'login.locked' : 'login.fail', entity: 'login', entity_id: username.trim().toLowerCase().slice(0, 60),
      new_value: JSON.stringify({ reason: e.message }), ip_address: String(req.ip || '').slice(0, 45),
    }]).catch((err) => console.error('Audit:', err.message));
    if (locked) console.warn(`Login locked for 15 minutes after repeated wrong passwords: "${username.trim().slice(0, 60)}" from ${req.ip}`);
    logWarn('auth', `Login failed for "${username.trim().slice(0, 60)}": ${e.message}${locked ? ' (now locked for 15 minutes)' : ''}`, { ip: req.ip, method: 'POST', path: '/api/auth/login', status: 401 });
    return res.status(401).json({ error: e.message });
  }
  loginSucceeded(username);
  const token = await createSession(user, req);
  logInfo('auth', `Logged in: ${user.name || user.id} (${user.role})`, { user: user.id, role: user.role, ip: req.ip, method: 'POST', path: '/api/auth/login', status: 200, details: { agent: String(req.headers['user-agent'] || '').slice(0, 200) } });
  // An operator's login starts the shift: login time, late minutes, and entering time
  if (user.role === 'operator') await startShift(user, await getProject());
  res.json({ token, user });
}));

// Reads the session from "Authorization: Bearer <token>" (or ?token= for file downloads)
app.use('/api', wrap(async (req, _res, next) => {
  req.token = tokenOf(req);
  req.user = req.token ? await sessionUser(req.token) : null;
  next();
}));
const requireRole = (...roles) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Please log in.' });
  if (!roles.includes(req.user.role)) return res.status(403).json({ error: 'You do not have access to this page.' });
  next();
};

// A one-time link (60 seconds) for a file the browser downloads itself: CSV, Excel, PDF, ZIP, backups
app.post('/api/files/ticket', requireRole('admin', 'operator'), createTicket);
app.get('/api/auth/me', requireRole('admin', 'operator'), (req, res) => res.json({ user: req.user }));
// Auto logout when idle (Settings > Security): the screen asks how long, and ends the login itself
app.get('/api/session-policy', requireRole('admin', 'operator'), (_req, res) => res.json({ idleLogoutMinutes: idleLogoutMinutes() }));
// Ended because nobody used the screen: the login ends, and an operator's day is logged out at the last sign of
// work (so the logout shows on Attendance). Logging in again carries on the same day.
app.post('/api/auth/idle-logout', wrap(async (req, res) => {
  if (req.user?.role === 'operator') {
    await endShift(req.user.id, await getProject(), 'Logged out automatically: the screen was not used.', { atLastActivity: true, event: 'idle_logout' });
  }
  if (req.user) logInfo('auth', `Auto logout (screen not used): ${req.user.name || req.user.id}`, reqInfo(req));
  await endSession(req.token);
  res.json({ ok: true });
}));
app.post('/api/auth/logout', wrap(async (req, res) => {
  if (req.user?.role === 'operator') await endShift(req.user.id, await getProject());
  if (req.user) logInfo('auth', `Logged out: ${req.user.name || req.user.id}`, reqInfo(req));
  await endSession(req.token);
  res.json({ ok: true });
}));

// Errors in the browser (page crashed, a script failed, the server could not be reached), for the system log.
// Open to everyone (the login page too), at most 30 per minute from one address; only short text is kept.
const clientLogHits = new Map();
setInterval(() => clientLogHits.clear(), 60 * 1000).unref();
app.post('/api/client-log', (req, res) => {
  const n = (clientLogHits.get(req.ip) || 0) + 1;
  clientLogHits.set(req.ip, n);
  if (n > 30) return res.json({ ok: false });
  const b = req.body || {};
  const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
  const level = ['error', 'warn', 'info'].includes(b.level) ? b.level : 'error';
  log({
    ...reqInfo(req), level, category: 'client', path: text(b.page, 300) || null, method: null,
    message: `Browser: ${text(b.message, 800) || 'error'}`,
    details: { kind: text(b.kind, 40), source: text(b.source, 300), stack: text(b.stack, 4000), api: text(b.api, 300), status: Number.isInteger(b.status) ? b.status : undefined, agent: String(req.headers['user-agent'] || '').slice(0, 200) },
  });
  res.json({ ok: true });
});

// Role gates: admin screens for admins only, entry screens for operators only
app.use('/api/admin', requireRole('admin'));
app.use('/api/operator', requireRole('operator'));
// Book entry: operators, and admins who enter books themselves (their records are saved under their own login)
app.use(['/api/records', '/api/checks', '/api/isbn'], requireRole('operator', 'admin'));
// An operator can only read and change their own data
app.use('/api/operator/:id', (req, res, next) => (req.params.id === req.user.id ? next() : res.status(403).json({ error: 'Not your record.' })));

registerOperatorRoutes(app, { wrap });
registerAdminRoutes(app, { wrap, requireRole });
// Settings > General > Database connection (admins only: after the /api/admin login check above)
registerAdminDbSettingsRoutes(app, { wrap, reconnect: connectDb });

/* ---------------- New book record: form settings, ISBN lookup, save, edit (stored in MySQL) ---------------- */
const nowTime = (d = new Date()) => timeLabel(d);
const extraWords = () => new Set(getConfig().spellWords.map((w) => w.toLowerCase()));
const i13Of = (isbn) => (isbnValid(isbn) ? toIsbn13(isbn) : null);

/** Keeps only the fields on the admin's form, trims them, and fills the system fields. */
function cleanFields(input = {}) {
  const config = getConfig();
  const out = {};
  for (const fd of config.fields) {
    if (fd.auto === 'accession' || fd.auto === 'rfid' || fd.auto === 'quantity') continue;
    const v = input[fd.key];
    // Very long input is cut far above the limit, so the checks can still report it as too long
    if (fd.type === 'checkbox') { out[fd.key] = [true, 1, '1', 'true', 'yes'].includes(v) ? '1' : '0'; continue; }
    out[fd.key] = v === undefined || v === null ? '' : String(v).trim().slice(0, 5000);
  }
  // "Show only when … is ticked": not ticked means the field is not used, so it is saved empty
  for (const fd of config.fields) if (fd.showIf && out[fd.showIf] !== '1') out[fd.key] = '';
  // ISBN: spaces, hyphens and an "ISBN" in front are dropped. Letters are kept, so the checks can say the ISBN has
  // letters (instead of dropping them and calling the field empty).
  out.isbn = String(out.isbn || '').replace(/^\s*ISBN(?:-1[03])?:?/i, '').replace(/[\s\-‐-―]/g, '').toUpperCase();
  // Book number and call number: typed by the operator (when the admin chose that), or made by the system
  // from the author and the class number in the chosen scheme
  Object.assign(out, derivedNumbers(out, config));
  return out;
}
async function checkRecord(fields, opts = {}) {
  const existing = await store.findSimilar({ isbn13: i13Of(fields.isbn), title: fields.title, author: fields.author, edition: fields.edition });
  return runChecks(fields, existing, enabledChecks(), { config: getConfig(), extraWords: extraWords(), ...opts });
}
const resultLabel = (result) => {
  const first = result.checks.find((c) => c.tone !== 'green');
  return first ? { label: `${first.bold} flagged`, tone: first.tone } : { label: 'Saved, no flags', tone: 'green' };
};
const summary = (r) => ({
  key: r.key, acc: r.acc, batch: r.batch, copy: r.copy, copies: r.copies, operator: r.operator,
  saved: nowTime(r.createdAt), savedDate: r.createdAt ? localDate(new Date(r.createdAt)) : '', updated: r.updatedAt ? nowTime(r.updatedAt) : null,
  title: r.title, isbn: r.isbn, author: r.author, edition: r.edition, result: r.result, draft: !!r.draft, coverImageId: r.coverImageId || null,
  rfid: r.rfid || '', tagWritten: r.rfidProgrammedAt ? nowTime(r.rfidProgrammedAt) : null,
});
async function ownRecord(req, res) {
  const k = String(req.params.key);
  const r = k.startsWith('D-') ? await store.getDraft(k, req.user.id) : await store.getBook(k);
  if (!r || r.operator !== req.user.id) { res.status(404).json({ error: 'Record not found.' }); return null; }
  return r;
}

// Book cover images (fetched through the encrypted channel and shown from a blob: address)
app.get('/api/images/:id', requireRole('admin', 'operator'), wrap(async (req, res) => sendImage(req.params.id, res)));

// tagWriting: this login may write accession numbers to RFID tags (given per operator in Settings > RFID reader)
app.get('/api/form-config', requireRole('admin', 'operator'), wrap(async (req, res) => {
  res.json({ ...getConfig(), tagWriting: await tagWriting(req) });
}));
// New record form: an operator adds an option to a drop-down the admin opened for it (e.g. a new library)
app.post('/api/form-config/options', requireRole('admin', 'operator'), wrap(async (req, res) => {
  const key = String(req.body?.key || '').slice(0, 40);
  const r = await addFieldOption(key, req.body?.value, req.user.name);
  if (!r.existed) {
    await store.db().query('INSERT INTO audit_log SET ?', [{ user_code: req.user.id, action: 'form.option.add', entity: 'form_field', entity_id: key, new_value: JSON.stringify({ option: r.option }) }]).catch(() => {});
  }
  res.json({ option: r.option, existed: r.existed, config: { ...r.config, tagWriting: await tagWriting(req) } });
}));
/* Masters: the lists behind the form's drop-downs (Library, Location, Shelf …) */
app.get('/api/admin/masters', wrap(async (_req, res) => res.json(await listMasters())));
app.put('/api/admin/masters/:key', wrap(async (req, res) => res.json(await saveMaster(String(req.params.key).slice(0, 40), req.body || {}, req.user))));
app.put('/api/admin/form-config', wrap(async (req, res) => {
  // Check the settings exactly as the admin sent them, so nothing is silently changed
  const problems = validateConfig(req.body || {});
  if (problems.length) return res.status(400).json({ error: problems.length === 1 ? problems[0].message : `${problems.length} problems in the form settings. First: ${problems[0].message}`, problems });
  let next;
  try { next = sanitizeConfig(req.body, getConfig()); } catch (e) { return res.status(400).json({ error: e.message }); }
  res.json(await saveConfig(next, req.user.name));
}));
/* Settings > Security: auto logout after this many hours with no keyboard or mouse (0 = never) */
app.get('/api/admin/security', (_req, res) => res.json(appSetting('security')));
app.put('/api/admin/security', wrap(async (req, res) => {
  const h = Number(req.body?.idleLogoutHours);
  if (!Number.isFinite(h) || h < 0 || h > 24 || Math.round(h * 4) !== h * 4) {
    return res.status(400).json({ error: 'Auto logout: choose 0 (never) or a time from 15 minutes to 24 hours, in steps of 15 minutes.' });
  }
  res.json(await saveAppSetting('security', { idleLogoutHours: h }, req.user.id));
}));

/* Settings > Backups: back up now, automatic backups, download and delete */
app.get('/api/admin/backups', (_req, res) => res.json(backupOverview()));
app.post('/api/admin/backups', wrap(async (req, res) => {
  // Written in the background (a large database takes a while); the screen follows it with GET /api/admin/backups
  const p = runBackup('manual', req.user);
  p.catch(() => {}); // the result is shown in the overview
  await new Promise((r) => setTimeout(r, 300)); // an error at once (e.g. already running) is shown at once
  const o = backupOverview();
  if (!o.running && o.last && !o.last.ok) return res.status(500).json({ error: `The backup could not be made: ${o.last.error}` });
  res.json(o);
}));
app.put('/api/admin/backups/settings', wrap(async (req, res) => { await saveBackupSettings(req.body || {}, req.user); res.json(backupOverview()); }));
app.get('/api/admin/backups/:name/download', wrap(async (req, res) => {
  const p = backupPath(req.params.name);
  res.setHeader('Content-Type', p.endsWith('.gz') ? 'application/gzip' : 'application/sql; charset=utf-8');
  res.download(p, req.params.name);
}));
app.post('/api/admin/backups/:name/delete', wrap(async (req, res) => { await deleteBackup(req.params.name, req.user); res.json(backupOverview()); }));

app.post('/api/admin/form-config/reset', wrap(async (req, res) => res.json(await resetConfig(req.user.name))));

app.get('/api/isbn/:isbn', wrap(async (req, res) => {
  if (!getConfig().isbnLookup) return res.json({ found: false, note: 'ISBN lookup is turned off by the admin.' });
  const i13 = i13Of(req.params.isbn);
  const prev = i13 ? await store.firstByIsbn13(i13) : null;
  res.json(await lookupIsbn(req.params.isbn, prev ? [{ ...prev, acc: prev.acc || 'a saved record without accession number' }] : []));
}));

/* Accession numbers. The counter lives in the database, so every computer gets the same next number. */
const accFmt = () => accessionSettings(getConfig());
const accField = () => getConfig().fields.find((f) => f.auto === 'accession');
const accErr = (res, msg, extra = {}) => res.status(400).json({ error: msg, errors: { accession: msg }, ...extra });
const accTaken = (res, e) => res.status(409).json({ error: e.message, errors: { accession: e.message }, code: 'ACCESSION_TAKEN', nextFree: e.nextFree });

app.get('/api/records/next-accession', wrap(async (_req, res) => {
  const fmt = accFmt();
  res.json({ ...(await store.peekAccession(fmt)), settings: fmt, required: !!accField()?.required });
}));
/* RFID tags, read from the tag reader for each copy. A tag can be on one book only. */
const rfidField = () => getConfig().fields.find((f) => f.auto === 'rfid');
// Tag writing is given per operator login (only people with a reader). For them the tag is placed on the reader
// right after saving (and linked then), so it is not needed to save.
// May this login write accession numbers to RFID tags? Operators when the admin gave it; an admin always
const tagWriting = async (req) => req.user.role === 'admin' || (req.user.role === 'operator' && store.canWriteTags(req.user.id));
const NO_TAG_WRITING = 'Writing tags is not given to your login. The admin can give it in Settings > RFID reader.';
const rfidRequired = (writer) => !!(rfidField()?.visible && rfidField().required) && !writer;
const rfidErr = (res, msg, extra = {}) => res.status(400).json({ error: msg, errors: { rfid: msg }, ...extra });
const usedByText = (o) => `${o.acc ? `accession ${o.acc}` : 'a record without accession number'}${o.title ? ` (${o.title})` : ''}`;
const rfidTaken = (res, owners) => res.status(409).json({
  error: owners.length === 1 ? `RFID tag ${owners[0].rfid} is already on ${usedByText(owners[0])}. Use a new tag.` : `${owners.length} of these RFID tags are already on other books. Use new tags.`,
  errors: { rfid: 'Tag already used on another book.' }, code: 'RFID_TAKEN', taken: owners.map((o) => o.rfid),
});

/** The tags sent for `count` copies -> { tags: [tag | null] } or { error }. */
function readTags(list, count, writer) {
  const tags = Array.from({ length: count }, (_, i) => cleanTag(Array.isArray(list) ? list[i] : ''));
  for (let i = 0; i < count; i++) {
    if (!tags[i]) continue;
    const p = tagProblem(tags[i]);
    if (p) return { error: count > 1 ? `Copy ${i + 1}: ${p}` : p };
    const j = tags.indexOf(tags[i]);
    if (j < i) return { error: `Copy ${j + 1} and copy ${i + 1} have the same RFID tag. Each copy needs its own tag.` };
  }
  const read = tags.filter(Boolean).length;
  if (rfidRequired(writer) && read < count) {
    return { error: count > 1 ? `Read the RFID tag of every copy before saving (${read} of ${count} read).` : 'Read the RFID tag before saving.' };
  }
  return { tags: tags.map((t) => t || null) };
}

// While the operator reads tags: is this tag already on a saved book? (?except=<record key> when editing)
app.get('/api/records/rfid-check', wrap(async (req, res) => {
  const tag = cleanTag(req.query.tag);
  const problem = tagProblem(tag);
  if (problem) return res.json({ tag, ok: false, problem });
  const [owner] = await store.rfidOwners([tag], req.query.except ? [req.query.except] : []);
  res.json(owner ? { tag, ok: false, problem: `Already on ${usedByText(owner)}.`, usedBy: owner } : { tag, ok: true });
}));

// While the operator types an accession number: is it (or, for several copies, any number in the run) already saved?
// ?value=<typed>&quantity=<copies>&except=<record key> when editing. The save checks again inside its transaction.
app.get('/api/records/accession-check', wrap(async (req, res) => {
  const fmt = accFmt();
  const value = String(req.query.value ?? '').slice(0, 100);
  const parsed = parseAccession(value, fmt);
  if (!parsed) return res.json({ value, ok: true });
  const q = Math.min(getConfig().maxQuantity || 1, Math.max(1, Math.round(Number(req.query.quantity) || 1)));
  const list = parsed.number === null ? [parsed.text] : accessionRange(parsed.number, q, fmt);
  const owners = await store.accessionOwners(list, req.query.except ? [req.query.except] : []);
  if (!owners.length) return res.json({ value, ok: true });
  const o = owners[0];
  const problem = owners.length > 1
    ? `${owners.length} of these accession numbers are already used (${owners.slice(0, 3).map((x) => x.acc).join(', ')}${owners.length > 3 ? ' …' : ''}).`
    : `Accession ${o.acc} is already used${o.title ? ` on "${o.title}"` : ''}.`;
  res.json({ value, ok: false, problem, taken: owners.map((x) => x.acc) });
}));

// Tag writing (My records > Tag, and after saving a new record): may the accession number go on this tag?
app.get('/api/records/:key/tag-check', wrap(async (req, res) => {
  if (!(await tagWriting(req))) return res.status(403).json({ error: NO_TAG_WRITING });
  const tag = cleanTag(req.query.tag);
  const problem = tagProblem(tag);
  if (problem) return res.status(400).json({ error: problem });
  // The record and "is this tag on another book?" are read at the same time (the database is far away)
  const [r, owners] = await Promise.all([ownRecord(req, res), store.rfidOwners([tag], [String(req.params.key)])]);
  if (!r) return;
  if (r.draft) return res.status(400).json({ error: 'Save the record first. A draft has no accession number.' });
  if (!r.acc) return res.status(400).json({ error: 'This record has no accession number yet. Add it with Edit first.' });
  // The tag placed becomes the book's tag: a different tag the book had before is replaced. A tag that still carries
  // another book's number is overwritten with this one (the tag is reused), and is taken off that book when written.
  const [owner] = owners;
  res.json({ ok: true, tag, accession: r.acc, replaces: r.rfid && r.rfid !== tag ? r.rfid : null, takesFrom: owner ? { acc: owner.acc, title: owner.title } : null });
}));
// My records > Tag: the accession number was written to the tag and read back
app.post('/api/records/:key/tag-written', wrap(async (req, res) => {
  if (!(await tagWriting(req))) return res.status(403).json({ error: NO_TAG_WRITING });
  const r = await ownRecord(req, res);
  if (!r) return;
  if (r.draft || !r.acc) return res.status(400).json({ error: 'This record has no accession number.' });
  const tag = cleanTag(req.body?.tag);
  const problem = tagProblem(tag);
  if (problem) return res.status(400).json({ error: problem });
  // The tag now carries this book's number: it is linked here, and taken off any other book it was linked to
  let takenFrom = [];
  try { takenFrom = await store.markTagWritten(r.key, tag, { oldTag: r.rfid || null, acc: r.acc, by: req.user.id }); } catch (e) {
    if (e.code === 'RFID_TAKEN') return res.status(409).json({ error: e.message });
    throw e;
  }
  res.json({ ok: true, tag, accession: r.acc, replaced: r.rfid && r.rfid !== tag ? r.rfid : null, takenFrom: takenFrom.map((x) => x.acc).filter(Boolean) });
}));

// ?prefix=&suffix= : the highest number used with a prefix/suffix the admin is typing (each prefix is its own series)
app.get('/api/admin/accession', wrap(async (req, res) => {
  const q = req.query || {};
  const fmt = q.prefix !== undefined || q.suffix !== undefined
    ? { ...accFmt(), prefix: String(q.prefix ?? '').trim().slice(0, 20), suffix: String(q.suffix ?? '').trim().slice(0, 20) } : accFmt();
  res.json({ settings: accFmt(), ...(await store.accessionStatus(fmt)) });
}));
app.put('/api/admin/accession/next', wrap(async (req, res) => {
  const n = Number(req.body?.next);
  if (!Number.isInteger(n) || n < 1 || n > 4294967295) return res.status(400).json({ error: 'The next number must be a whole number above 0.' });
  try {
    await store.setNextAccession(n, accFmt());
    res.json({ settings: accFmt(), ...(await store.accessionStatus(accFmt())) });
  } catch (e) {
    if (e.code === 'BAD_NEXT') return res.status(400).json({ error: e.message });
    throw e;
  }
}));

// Settings > General > Accession number: format (mode, prefix, suffix, digits) and the starting number, saved together
app.put('/api/admin/accession', wrap(async (req, res) => {
  const b = req.body || {};
  const a = {
    mode: 'auto', // always automatic: operators never type accession numbers
    prefix: String(b.prefix ?? '').trim(), suffix: String(b.suffix ?? '').trim(), digits: Number(b.digits),
  };
  const problems = validateAccessionSettings(a);
  if (problems.length) return res.status(400).json({ error: problems[0].message, problems });
  if (b.next !== undefined && b.next !== null && b.next !== '') {
    const n = Number(b.next);
    if (!Number.isInteger(n) || n < 1 || n > 4294967295) return res.status(400).json({ error: 'The starting number must be a whole number above 0.' });
    const now = await store.accessionStatus(accFmt());
    const formatChanged = a.prefix !== accFmt().prefix || a.suffix !== accFmt().suffix;
    // Checked against the series of the new prefix/suffix
    if (n !== now.next || formatChanged) {
      try { await store.setNextAccession(n, { ...accFmt(), ...a }); } catch (e) {
        if (e.code === 'BAD_NEXT') return res.status(400).json({ error: e.message });
        throw e;
      }
    }
  }
  const before = accFmt();
  if (JSON.stringify(before) !== JSON.stringify({ ...before, ...a })) await saveConfig({ ...getConfig(), accession: a }, req.user.name);
  res.json({ settings: accFmt(), ...(await store.accessionStatus(accFmt())) });
}));

/**
 * What the operator asked for -> how the accession is given.
 *   mode 'next'   the next free number from the database
 *   mode 'manual' the number the operator typed
 *   mode 'none'   no accession yet (only when the admin made it optional)
 *   mode 'keep'   (edit only) leave the record's accession as it is
 * Returns { plan } or { error }.
 */
function accessionPlan({ mode, value, quantity, editing = false, hasAccession = false }) {
  const fmt = accFmt();
  const required = !!accField()?.required;
  if (mode === 'keep') return { plan: null };
  if (mode === 'none') {
    if (required) return { error: `${accField().label} is mandatory.` };
    return { plan: { kind: 'none' } };
  }
  if (mode === 'manual') {
    // A typed number is allowed in either mode (new record or correcting a saved one); allocate() refuses a number
    // already on another book.
    const parsed = parseAccession(value, fmt);
    if (!parsed) return required ? { error: `${accField().label} is mandatory.` } : { plan: { kind: 'none' } };
    if (parsed.number === null && quantity > 1) return { error: `Type a number to save ${quantity} copies, so each copy can get the next number.` };
    if (parsed.text.length > 40) return { error: 'The accession number can have at most 40 characters.' };
    return { plan: { kind: 'manual', number: parsed.number, text: parsed.text } };
  }
  if (editing && hasAccession) return { plan: null }; // an existing number is never replaced without being asked
  return { plan: { kind: 'next' } };
}

app.post('/api/checks', wrap(async (req, res) => {
  const { fields = req.body || {}, ignore, selfKeys } = req.body || {};
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return res.status(400).json({ error: 'The record could not be read.' });
  res.json(await checkRecord(cleanFields(fields), { ignore: textList(ignore), selfKeys: textList(selfKeys, { max: 1000, len: 20 }) }));
}));

// A save the form refused (fields marked in red): kept for the Quality and review report, so mistakes that never
// reach the reviewer (empty mandatory fields, wrong formats, ISBN check digit) are counted too.
// body: { errors: { fieldKey: message } }
app.post('/api/records/save-refused', wrap(async (req, res) => {
  const errs = req.body?.errors && typeof req.body.errors === 'object' && !Array.isArray(req.body.errors) ? req.body.errors : {};
  const config = getConfig();
  const out = {};
  for (const [k, m] of Object.entries(errs).slice(0, 60)) {
    const fd = config.fields.find((f) => f.key === k);
    if (!fd) continue;
    const msg = String(m || '');
    out[k] = /mandatory|must be ticked|Tap the|Read the RFID/i.test(msg) ? 'empty' : k === 'isbn' ? 'isbn' : 'format';
  }
  if (Object.keys(out).length) {
    await store.db().query('INSERT INTO audit_log SET ?', [{ user_code: req.user.id, action: 'record.save_refused', entity: 'operator', entity_id: req.user.id, new_value: JSON.stringify(out) }]);
  }
  res.json({ ok: true });
}));

// My records (newest first), drafts first
// ?from=YYYY-MM-DD&to=YYYY-MM-DD: only records saved (drafts: last changed) between these days, library time
app.get('/api/records', wrap(async (req, res) => {
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
  const range = { from: day(req.query.from), to: day(req.query.to) };
  if (range.from && range.to && range.to < range.from) return res.status(400).json({ error: 'The "to" date is before the "from" date.' });
  const [drafts, books] = await Promise.all([store.listDrafts(req.user.id), store.listBooks(req.user.id, range.from || range.to ? 5000 : 500, range)]);
  const inRange = (d) => (!range.from || d >= range.from) && (!range.to || d <= range.to);
  res.json([...drafts.filter((d) => inRange(localDate(new Date(d.updatedAt || d.createdAt)))), ...books].map(summary));
}));

app.get('/api/records/:key', wrap(async (req, res) => {
  const r = await ownRecord(req, res);
  if (!r) return;
  const batch = r.batch ? await store.batchMembers(r.batch) : [{ key: r.key, acc: r.acc }];
  // A record sent back: only the fields the reviewer questioned can be changed (null = all)
  const editable = r.status === 'sent_back' ? await sentBackEditable(r.key) : null;
  res.json({ ...summary(r), fields: { ...r.fields, accession: r.draft ? '' : r.acc, rfid: r.rfid || '' }, batch, ignore: r.ignore || [], coverImageId: r.coverImageId || null, editable });
}));

/**
 * Saves a new book. `quantity` copies are saved, each with the next accession number
 * (quantity 4 from 073453 saves 073453, 073454, 073455, 073456). A draft takes no accession number.
 */
app.post('/api/records', wrap(async (req, res) => {
  const config = getConfig();
  const { fields: input = {}, quantity: qIn = 1, draft = false, draftId: draftIn = null, ignore: ignoreIn, accessionMode = 'next', accession = '', cover, rfids = [] } = req.body || {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return res.status(400).json({ error: 'The record could not be read.' });
  if (cover !== undefined && cover !== null && (typeof cover !== 'object' || Array.isArray(cover))) return res.status(400).json({ error: 'The book image could not be read.' });
  const ignore = textList(ignoreIn);
  const draftId = typeof draftIn === 'string' || typeof draftIn === 'number' ? String(draftIn).slice(0, 30) : null;
  const qField = config.fields.find((x) => x.auto === 'quantity');
  // A draft may be unfinished; a real save needs a valid number of copies
  const qErr = draft ? null : validateQuantity(qIn, config);
  if (qErr) return res.status(400).json({ error: qErr, errors: { quantity: qErr } });
  const quantity = qField?.visible ? Math.min(config.maxQuantity, Math.max(1, Math.round(Number(qIn) || 1))) : 1;
  const fields = cleanFields(input);

  if (draft) {
    const img = await resolveCover(cover, { isbn13: i13Of(fields.isbn), by: req.user.id });
    const d = await store.saveDraft({ draftId, operatorId: req.user.id, fields, copies: quantity, ignore, coverImageId: img ? img.id : undefined });
    return res.json({ ok: true, draft: summary(d), nextAccession: (await store.peekAccession(accFmt())).accession });
  }

  const ap = accessionPlan({ mode: accessionMode, value: accession, quantity });
  if (ap.error) return accErr(res, ap.error);
  // Each trip to the database costs time (much more when it is on another server), so the look-ups that do not
  // depend on each other run at the same time: on a break?, may write tags?, the checks (duplicates) and the
  // operator's right-first-time share (for the spot check)
  const [onBreak, writer, result, rft] = await Promise.all([
    breakNow(req.user.id), tagWriting(req), checkRecord(fields, { ignore }), operatorRftOf(req.user.id),
  ]);
  if (onBreak) return res.status(409).json({ error: 'You are on a break. End the break to save records.', code: 'ON_BREAK' });
  const rt = readTags(rfids, quantity, writer);
  if (rt.error) return rfidErr(res, rt.error);
  if (result.blocked) return res.status(400).json({ error: 'Fill the mandatory fields and fix the format errors before saving.', errors: result.errors, result });
  // Whether the tags are on other books, and keeping the book image, at the same time
  const coverP = resolveCover(cover, { isbn13: i13Of(fields.isbn), by: req.user.id });
  coverP.catch(() => {}); // handled below; avoids an unhandled rejection if an earlier step returns first
  const owners = await store.rfidOwners(rt.tags);
  const dropCover = async () => { // not saved after all: an image kept for this save is not needed
    try { const img = await coverP; if (img?.id && cover?.kind !== 'image') await store.deleteImage(img.id); } catch { /* ignore */ }
  };
  if (owners.length) { dropCover(); return rfidTaken(res, owners); }
  const readAt = new Date();
  // Flags, review status and spot check are worked out now and written with the books, in one transaction
  const [img, plan] = await Promise.all([coverP, planNewSave(result, fields, req.user.id, quantity, rft)]);
  const coverId = img ? img.id : null;

  let saved;
  try {
    saved = await store.insertCopies({
      fields, quantity, operatorId: req.user.id, isbn13: i13Of(fields.isbn), result: resultLabel(result), ignore,
      // A tag read from the reader is on the book and read back, so it counts as pasted and verified
      copyOf: (i) => ({
        rfid: rt.tags[i], rfid_pasted_at: rt.tags[i] ? readAt : null, rfid_verified_at: rt.tags[i] ? readAt : null, cover_image_id: coverId,
        ...plan.copy(i).columns,
      }),
      afterInsert: (conn, ids) => writeNewSaveRows(conn, ids, plan, result),
      plan: ap.plan, fmt: accFmt(),
    });
  } catch (e) {
    if (e.code === 'ACCESSION_TAKEN') return accTaken(res, e);
    if (e.code === 'RFID_TAKEN') return res.status(409).json({ error: e.message, errors: { rfid: e.message }, code: 'RFID_TAKEN', taken: [] });
    throw e;
  }
  // The rest at the same time: remove the draft, the operator's timeline event, and the next number to suggest
  const [next] = await Promise.all([
    store.peekAccession(accFmt(), ap.plan.kind === 'next' ? saved.counterAfter : null),
    draftId ? store.deleteDraft(draftId, req.user.id) : null,
    logSaveEvent(req.user.id, fields).catch((e) => console.error('Save event:', e.message)),
  ]);
  res.json({ ok: true, records: saved.records, accessions: saved.records.map((x) => x.acc), batch: saved.batch, flags: result.flags, nextAccession: next.accession, nextNumber: next.number });
}));

/**
 * Edits a saved record. With applyToBatch, the same book details go to every copy saved with it.
 * Also used to resubmit a record that was sent back (opts.resubmit).
 */
async function editRecord(req, res, opts = {}) {
  // At the same time (each is a trip to the database): on a break?, the record, may this login write tags?
  const [onBreak, r, writer] = await Promise.all([breakNow(req.user.id), ownRecord(req, res), tagWriting(req)]);
  if (!r) return; // ownRecord answered (not found / not yours)
  if (onBreak) return res.status(409).json({ error: 'You are on a break. End the break to save records.', code: 'ON_BREAK' });
  if (r.draft) return res.status(400).json({ error: 'Open the draft in New record to finish it.' });
  if (['exported', 'loaded'].includes(r.status)) return res.status(400).json({ error: 'This record was exported to SOUL and is locked. Ask the admin if it must change.' });
  const { fields: input = {}, applyToBatch = false, ignore: ignoreIn, accessionMode = 'keep', accession = '', cover, rfid: rfidIn } = req.body || {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return res.status(400).json({ error: 'The record could not be read.' });
  if (cover !== undefined && cover !== null && (typeof cover !== 'object' || Array.isArray(cover))) return res.status(400).json({ error: 'The book image could not be read.' });
  const ignore = textList(ignoreIn);
  // The RFID tag of this copy: left as it is when not sent, '' removes it, a tag number replaces it
  let rfid;
  if (rfidIn !== undefined && rfidIn !== null) {
    rfid = cleanTag(rfidIn) || null;
    if (!rfid && rfidRequired(writer)) return rfidErr(res, 'Read the RFID tag before saving.');
    if (rfid) {
      const p = tagProblem(rfid);
      if (p) return rfidErr(res, p);
      const owners = await store.rfidOwners([rfid], [r.key]);
      if (owners.length) return rfidTaken(res, owners);
    }
  } else if (!r.rfid && rfidRequired(writer) && !opts.resubmit) {
    return rfidErr(res, 'This copy has no RFID tag yet. Read its tag before saving.');
  }
  // The accession of this copy: keep it, change it (manual mode), give the next number, or leave it empty
  if (accessionMode === 'keep' && !r.acc && accField()?.required) return accErr(res, `${accField().label} is mandatory. Give this record a number before saving.`);
  const ap = accessionPlan({ mode: accessionMode, value: accession, quantity: 1, editing: true, hasAccession: !!r.acc });
  if (ap.error) return accErr(res, ap.error);
  const keys = applyToBatch && r.batch ? (await store.batchMembers(r.batch)).map((x) => x.key) : [r.key];
  // A book / call number the system made (not changed by the operator) is made again from the new values,
  // so it follows a corrected author or class number (e.g. on "Sent back to me", which does not send them)
  const base = { ...r.fields };
  const made = derivedNumbers({ ...r.fields, bookNumber: '', callNumber: '' }, getConfig());
  for (const k of ['bookNumber', 'callNumber']) if (!(k in input) && String(base[k] ?? '') === made[k]) base[k] = '';
  const fields = cleanFields({ ...base, ...input });
  // Sent back by a reviewer: only the questioned fields may change, so nothing else is changed by mistake
  if (r.status === 'sent_back') {
    // No particular field questioned (e.g. a spot check): the fields the checks find a problem in when it was saved
    const editable = (await sentBackEditable(r.key))
      || spotCheckEditable(problemFields(await checkRecord(cleanFields({ ...r.fields }), { ignore: r.ignore || [], selfKeys: [r.key] })),
        getConfig().fields.filter((f) => f.visible).map((f) => f.key));
    if (editable) {
      const before = cleanFields({ ...r.fields });
      const labelOf = (k) => getConfig().fields.find((f) => f.key === k)?.label || k;
      const locked = Object.keys(input).filter((k) => k !== 'accession' && k !== 'rfid' && !editable.includes(k) && String(fields[k] ?? '') !== String(before[k] ?? ''));
      if (rfid !== undefined && (rfid || null) !== (r.rfid || null) && !editable.includes('rfid')) locked.push('rfid');
      // A record without an accession may still be given the next number
      if (ap.plan && (r.acc || ap.plan.kind !== 'next') && !editable.includes('accession')) locked.push('accession');
      if (applyToBatch && keys.length > 1) return res.status(400).json({ error: 'A record sent back is corrected on its own copy only. Untick "apply to every copy".' });
      if (locked.length) {
        return res.status(400).json({ error: `Only the field the reviewer questioned can be changed (${editable.map(labelOf).join(', ')}). Undo the change to: ${locked.map(labelOf).join(', ')}.` });
      }
    }
  }
  const result = await checkRecord(fields, { ignore, selfKeys: keys });
  if (result.blocked) return res.status(400).json({ error: 'Fill the mandatory fields and fix the format errors before saving.', errors: result.errors, result });
  try {
    await store.updateBooks({ keys, mainKey: r.key, fields, isbn13: i13Of(fields.isbn), result: resultLabel(result), ignore, changedBy: req.user.id, accessionPlan: ap.plan, fmt: accFmt(), rfid });
  } catch (e) {
    if (e.code === 'ACCESSION_TAKEN') return accTaken(res, e);
    if (e.code === 'RFID_TAKEN') return res.status(409).json({ error: e.message, errors: { rfid: e.message }, code: 'RFID_TAKEN', taken: [] });
    throw e;
  }
  // Book image: changed only when the form sent one (the same image for every copy changed here)
  const img = await resolveCover(cover, { isbn13: i13Of(fields.isbn), by: req.user.id });
  if (img) await store.setCover(keys, img.id);
  await afterSave(keys.map(Number), result, fields, req.user.id, { edit: true, resubmit: opts.resubmit || r.status === 'sent_back' });
  const after = await store.getBook(r.key);
  res.json({ ok: true, updated: keys, accession: after?.acc || '', flags: result.flags });
}
app.put('/api/records/:key', wrap((req, res) => editRecord(req, res)));
// Sent back to me: the corrected record goes back to the review queue
app.post('/api/operator/:id/sentback/:key/resubmit', wrap((req, res) => editRecord(req, res, { resubmit: true })));

/* ---------------- Serve built client in production ---------------- */
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'client', 'dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/^(?!\/api).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}
// Unknown API address, then the last error handler (bad JSON, too large, anything unexpected)
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found.' }));
app.use(errorHandler);

// Connect to MySQL, create the tables if needed, load the settings and lists, then start.
// If the database cannot be reached the app still starts, so the settings can be fixed from the login page.
try {
  await connectDb();
} catch (e) {
  dbState.connected = false;
  dbState.error = e.code || e.message;
  appLogOffline();
  console.error(`Database not connected: ${e.code || e.message}. Check server/.env, or use the gear button on the login page.`);
}
// Every minute: working time from the shift start, and close days left open without a logout
const sweep = () => dbState.connected && sweepAttendance().catch((e) => console.error('Attendance sweep:', e.code || e.message));
sweep();
setInterval(sweep, 60 * 1000);
// Every minute: email the scheduled reports that are due (Settings > Email reports)
const mailCheck = () => dbState.connected && emailTick().catch((e) => console.error('Email reports:', e.code || e.message));
setTimeout(mailCheck, 15 * 1000);
setInterval(mailCheck, 60 * 1000);
// Every minute: the automatic database backup, when one is due (Settings > Backups)
const backupCheck = () => dbState.connected && backupTick().catch((e) => console.error('Backup:', e.code || e.message));
setTimeout(backupCheck, 30 * 1000);
setInterval(backupCheck, 60 * 1000);
// Once a day: system log entries older than the keep time are removed
const logPrune = () => dbState.connected && pruneAppLog().catch((e) => console.error('System log clean-up:', e.code || e.message));
setTimeout(logPrune, 60 * 1000);
setInterval(logPrune, 24 * 3600 * 1000);
// Once a day: login sessions that ended (expired or logged out) more than 30 days ago are removed
const sessionPrune = () => dbState.connected && store.db().query(
  'DELETE FROM user_sessions WHERE expires_at < UTC_TIMESTAMP() - INTERVAL 30 DAY OR revoked_at < UTC_TIMESTAMP() - INTERVAL 30 DAY',
).catch((e) => console.error('Session clean-up:', e.code || e.message));
setTimeout(sessionPrune, 90 * 1000);
setInterval(sessionPrune, 24 * 3600 * 1000);
app.listen(PORT, () => {
  console.log(`2CQR Data Entry Monitor API running on http://localhost:${PORT}`);
  logInfo('system', `Server started on port ${PORT} (Node ${process.version})`);
});
