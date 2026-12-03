import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runChecks } from './checks.js';
import { getConfig, saveConfig, resetConfig, sanitizeConfig, initFormConfig, validateConfig } from './formConfig.js';
import { validateQuantity } from '../shared/formRules.js';
import { lookupIsbn, isbnValid, toIsbn13, cleanIsbn } from './isbnLookup.js';
import * as store from './db.js';
import { accessionSettings, parseAccession, validateAccessionSettings, accessionRange } from '../shared/accession.js';
import { cleanTag, tagProblem } from '../shared/rfid.js';
import { derivedNumbers } from '../shared/classification.js';
import { loadRefData, enabledChecks } from './refdata.js';
import { verifyLogin, createSession, sessionUser, endSession } from './auth.js';
import { getProject, startShift, endShift, sweepAttendance, breakNow } from './shift.js';
import { afterSave, planNewSave, writeNewSaveRows, logSaveEvent } from './workflow.js';
import { timeLabel, localDate } from './time.js';
import { registerOperatorRoutes } from './operatorApi.js';
import { registerAdminRoutes } from './adminApi.js';
import { resolveCover, sendImage } from './bookImages.js';
import { emailTick } from './emailReports.js';
import { loadAppSettings, appSetting, saveAppSetting, idleLogoutMinutes } from './appSettings.js';
import { backupOverview, runBackup, backupPath, deleteBackup, saveBackupSettings, backupTick } from './backup.js';
import { securityHeaders, permissionsPolicy, noStore, corsOptions, csrfGuard, loginBlocked, loginFailed, loginSucceeded, errorHandler, serverErrorRef, parseQuery, textList } from './security.js';
import { installSecureChannel, createTicket } from './secureChannel.js';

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
// Request bodies are read and size-limited by the secure channel (8 MB for documents and photos, else 1 MB)

const PORT = process.env.PORT || 4000;

// Wraps async routes: a known problem (err.status) is shown to the user, anything else is logged
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => {
  if (e.status && e.status < 500) return res.status(e.status).json({ error: e.message });
  // Unexpected: logged with a reference; database / internal details are not sent to the browser
  const ref = serverErrorRef(e, req);
  res.status(500).json({ error: `Server error (ref ${ref}). Try again; if it keeps happening, tell the admin.` });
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
    loginFailed(username, req.ip);
    return res.status(401).json({ error: e.message });
  }
  loginSucceeded(username);
  const token = await createSession(user, req);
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
// Ended because nobody used the screen: only the login ends. An operator's shift is not ended here: logging in
// again carries on the same day.
app.post('/api/auth/idle-logout', wrap(async (req, res) => {
  await endSession(req.token);
  res.json({ ok: true });
}));
app.post('/api/auth/logout', wrap(async (req, res) => {
  if (req.user?.role === 'operator') await endShift(req.user.id, await getProject());
  await endSession(req.token);
  res.json({ ok: true });
}));

// Role gates: admin screens for admins only, entry screens for operators only
app.use('/api/admin', requireRole('admin'));
app.use(['/api/operator', '/api/records', '/api/checks', '/api/isbn'], requireRole('operator'));
// An operator can only read and change their own data
app.use('/api/operator/:id', (req, res, next) => (req.params.id === req.user.id ? next() : res.status(403).json({ error: 'Not your record.' })));

registerOperatorRoutes(app, { wrap });
registerAdminRoutes(app, { wrap, requireRole });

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
  out.isbn = cleanIsbn(out.isbn);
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
  res.json({ ...getConfig(), tagWriting: req.user.role === 'operator' && await store.canWriteTags(req.user.id) });
}));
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
  res.setHeader('Content-Type', 'application/gzip');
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
const tagWriting = (req) => store.canWriteTags(req.user.id);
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

app.get('/api/admin/accession', wrap(async (_req, res) => res.json({ settings: accFmt(), ...(await store.accessionStatus(accFmt())) })));
app.put('/api/admin/accession/next', wrap(async (req, res) => {
  const n = Number(req.body?.next);
  if (!Number.isInteger(n) || n < 1 || n > 4294967295) return res.status(400).json({ error: 'The next number must be a whole number above 0.' });
  try {
    await store.setNextAccession(n);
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
    if (n !== now.next) {
      try { await store.setNextAccession(n); } catch (e) {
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
  res.json({ ...summary(r), fields: { ...r.fields, accession: r.draft ? '' : r.acc, rfid: r.rfid || '' }, batch, ignore: r.ignore || [], coverImageId: r.coverImageId || null });
}));

/**
 * Saves a new book. `quantity` copies are saved, each with the next accession number
 * (quantity 4 from 073453 saves 073453, 073454, 073455, 073456). A draft takes no accession number.
 */
/** Refuses work while the operator is on a break. Returns true when refused. */
async function refuseOnBreak(req, res) {
  const kind = await breakNow(req.user.id);
  if (!kind) return false;
  res.status(409).json({ error: 'You are on a break. End the break to save records.', code: 'ON_BREAK' });
  return true;
}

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

  if (!draft && (await refuseOnBreak(req, res))) return;
  if (draft) {
    const img = await resolveCover(cover, { isbn13: i13Of(fields.isbn), by: req.user.id });
    const d = await store.saveDraft({ draftId, operatorId: req.user.id, fields, copies: quantity, ignore, coverImageId: img ? img.id : undefined });
    return res.json({ ok: true, draft: summary(d), nextAccession: (await store.peekAccession(accFmt())).accession });
  }

  const ap = accessionPlan({ mode: accessionMode, value: accession, quantity });
  if (ap.error) return accErr(res, ap.error);
  const rt = readTags(rfids, quantity, await tagWriting(req));
  if (rt.error) return rfidErr(res, rt.error);
  // The database is far away (~0.2 s a round trip), so work that does not depend on each other runs at the same time:
  // the checks (duplicates), whether the tags are on other books, and keeping the book image
  const coverP = resolveCover(cover, { isbn13: i13Of(fields.isbn), by: req.user.id });
  coverP.catch(() => {}); // handled below; avoids an unhandled rejection if an earlier step returns first
  const [result, owners] = await Promise.all([checkRecord(fields, { ignore }), store.rfidOwners(rt.tags)]);
  const dropCover = async () => { // not saved after all: an image kept for this save is not needed
    try { const img = await coverP; if (img?.id && cover?.kind !== 'image') await store.deleteImage(img.id); } catch { /* ignore */ }
  };
  if (result.blocked) { dropCover(); return res.status(400).json({ error: 'Fill the mandatory fields and fix the format errors before saving.', errors: result.errors, result }); }
  if (owners.length) { dropCover(); return rfidTaken(res, owners); }
  const readAt = new Date();
  // Flags, review status and spot check are worked out now and written with the books, in one transaction
  const [img, plan] = await Promise.all([coverP, planNewSave(result, fields, req.user.id, quantity)]);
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
  if (await refuseOnBreak(req, res)) return;
  const r = await ownRecord(req, res);
  if (!r) return;
  if (r.draft) return res.status(400).json({ error: 'Open the draft in New record to finish it.' });
  if (['exported', 'loaded'].includes(r.status)) return res.status(400).json({ error: 'This record was exported to SOUL and is locked. Ask the admin if it must change.' });
  const { fields: input = {}, applyToBatch = false, ignore: ignoreIn, accessionMode = 'keep', accession = '', cover, rfid: rfidIn } = req.body || {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return res.status(400).json({ error: 'The record could not be read.' });
  if (cover !== undefined && cover !== null && (typeof cover !== 'object' || Array.isArray(cover))) return res.status(400).json({ error: 'The book image could not be read.' });
  const ignore = textList(ignoreIn);
  // The RFID tag of this copy: left as it is when not sent, '' removes it, a tag number replaces it
  let rfid;
  const writer = await tagWriting(req);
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

// Connect to MySQL, create the tables if needed, load the settings and lists, then start
try {
  const name = await store.initDb();
  await initFormConfig();
  await loadAppSettings();
  await loadRefData();
  console.log(`MySQL connected: ${process.env.DB_HOST}/${name}`);
} catch (e) {
  console.error(`Could not start: ${e.code || e.message}. Check server/.env and the database.`);
  process.exit(1);
}
// Every minute: working time from the shift start, and close days left open without a logout
const sweep = () => sweepAttendance().catch((e) => console.error('Attendance sweep:', e.code || e.message));
sweep();
setInterval(sweep, 60 * 1000);
// Every minute: email the scheduled reports that are due (Settings > Email reports)
const mailCheck = () => emailTick().catch((e) => console.error('Email reports:', e.code || e.message));
setTimeout(mailCheck, 15 * 1000);
setInterval(mailCheck, 60 * 1000);
// Every minute: the automatic database backup, when one is due (Settings > Backups)
const backupCheck = () => backupTick().catch((e) => console.error('Backup:', e.code || e.message));
setTimeout(backupCheck, 30 * 1000);
setInterval(backupCheck, 60 * 1000);
app.listen(PORT, () => console.log(`2CQR Data Entry Monitor API running on http://localhost:${PORT}`));
