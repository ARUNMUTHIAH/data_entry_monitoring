// Email reports (Settings > Email reports).
//   - Sender (Gmail): the Gmail address and its App password, sender name, signature, and the receivers' email addresses
//   - Schedules: which reports, for which period, to whom (To / Cc / Bcc), every day / week / month at a time,
//     attached as PDF, Excel and/or CSV, optionally with the tables in the email itself
//   - A check every minute sends what is due. Each planned time is sent once, even after a restart:
//     a time missed while the server was off is sent when it starts again (only the latest one).
// The reports are the same as on the Reports page (report() in reports.js).
import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { db } from './db.js';
import { REPORTS, report, csvText } from './reports.js';
import { xlsxBuffer, pdfBuffer, fileName, shown } from './reportFiles.js';
import { getProject } from './shift.js';
import { localDate, localToDate, addDays, weekdayOf, shortDay, nowLabel, timeLabel, TZ } from './time.js';

const q = async (sql, params = []) => (await db().query(sql, params))[0];
const one = async (sql, params = []) => (await q(sql, params))[0] || null;
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const str = (v, max) => String(v ?? '').trim().slice(0, max);

export const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const FREQUENCIES = [
  { key: 'daily', label: 'Every day' },
  { key: 'weekly', label: 'Every week' },
  { key: 'monthly', label: 'Every month' },
];
export const PERIODS = [
  { key: 'today', label: 'Today (the day it is sent)' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'this_week', label: 'This week so far (Mon to the send day)' },
  { key: 'last_week', label: 'Last week (Mon to Sun)' },
  { key: 'last_7', label: 'Last 7 days' },
  { key: 'this_month', label: 'This month so far' },
  { key: 'last_month', label: 'Last month (whole month)' },
  { key: 'last_30', label: 'Last 30 days' },
];
export const FORMATS = [
  { key: 'pdf', label: 'PDF' },
  { key: 'xlsx', label: 'Excel (.xlsx)' },
  { key: 'csv', label: 'CSV' },
];
const REPORT_KEYS = REPORTS.map((r) => r.key);

/* ===================================================================== Password at rest */
// The SMTP password is kept encrypted. Key: EMAIL_SECRET in server/.env, else made from the database login.
const KEY = crypto.createHash('sha256').update(process.env.EMAIL_SECRET || `${process.env.DB_PASSWORD || ''}|${process.env.DB_NAME || ''}|2cqr-email`).digest();
function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${data.toString('base64')}`;
}
function decrypt(stored) {
  if (!stored) return '';
  try {
    const [v, iv, tag, data] = stored.split(':');
    if (v !== 'v1') throw new Error('format');
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
  } catch {
    throw bad('The saved mail password cannot be read (the server key changed). Enter the password again in Mail server and save.');
  }
}

/* ===================================================================== Email addresses */
const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
/** "a@x.com, b@y.com; c@z.com" -> ['a@x.com', ...]. Throws on a bad address. */
export function emailList(text, label, { required = false, max = 50 } = {}) {
  const list = [...new Set(String(text || '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean).map((x) => x.toLowerCase()))];
  const wrong = list.filter((x) => !EMAIL.test(x) || x.length > 150);
  if (wrong.length) throw bad(`${label}: "${wrong[0]}" is not an email address.`);
  if (required && !list.length) throw bad(`${label}: add at least one email address.`);
  if (list.length > max) throw bad(`${label}: at most ${max} addresses.`);
  return list;
}

/* ===================================================================== Mail server settings */
const settingsRow = () => one('SELECT * FROM email_settings WHERE project_id = 1');

// SMTP mail server. Empty = Gmail (smtp.gmail.com, port 587, STARTTLS), which needs a Gmail App password.
export const GMAIL = { host: 'smtp.gmail.com', port: 587, security: 'starttls' };
export const SECURITY = ['starttls', 'ssl', 'none'];
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
const isGmail = (host) => /(^|\.)(gmail|googlemail)\.com$/i.test(host || '');
// Gmail shows the App password in groups of 4 with spaces; other servers keep the password exactly as typed
const cleanPass = (p, host) => (isGmail(host) ? String(p).replace(/\s+/g, '') : String(p)).slice(0, 300);

/** Settings for the screen: the password is never sent, only whether one is saved. */
export async function getEmailSettings() {
  const r = await settingsRow();
  return {
    enabled: !!r?.enabled,
    host: r?.smtp_host || GMAIL.host,
    port: Number(r?.smtp_port) || GMAIL.port,
    security: SECURITY.includes(r?.smtp_security) ? r.smtp_security : GMAIL.security,
    username: r?.smtp_user || r?.from_email || '',
    hasPassword: !!r?.smtp_password,
    fromName: r?.from_name || '',
    fromEmail: r?.from_email || '',
    receivers: r?.receivers ? r.receivers.split(/\s*,\s*/).filter(Boolean) : [],
    signature: r?.signature || '',
    updatedAt: r?.updated_at || null,
  };
}

/** The SMTP fields from the form, checked. Fields not sent keep their saved value. */
function cleanSmtp(body, saved) {
  const host = str(body.host ?? saved.host, 200).toLowerCase() || GMAIL.host;
  if (!HOST.test(host)) throw bad('SMTP server: type a server name such as smtp.gmail.com.');
  const port = Number(body.port ?? saved.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad('Port: a number from 1 to 65535 (usually 587, or 465 for SSL).');
  const security = SECURITY.includes(body.security) ? body.security : saved.security;
  const username = str(body.username ?? saved.username, 150);
  const fromEmail = (str(body.fromEmail ?? saved.fromEmail, 150) || (EMAIL.test(username) ? username : '')).toLowerCase();
  if (fromEmail && !EMAIL.test(fromEmail)) throw bad('Sender email is not an email address.');
  return { host, port, security, username, fromEmail };
}

export async function saveEmailSettings(user, body = {}) {
  const saved = await getEmailSettings();
  const s = cleanSmtp(body, saved);
  const receivers = body.receivers === undefined ? saved.receivers
    : emailList(Array.isArray(body.receivers) ? body.receivers.join(',') : body.receivers, 'Receivers', { max: 50 });
  if (body.enabled && (!s.username || !s.fromEmail || (!saved.hasPassword && !body.password))) {
    throw bad('Fill the username, password and sender email (and save them) before turning automatic reports on.');
  }
  if (body.enabled && !receivers.length) throw bad('Add at least one receiver email before turning automatic reports on.');

  const row = {
    project_id: 1, enabled: body.enabled ? 1 : 0, smtp_host: s.host, smtp_port: s.port, smtp_security: s.security,
    smtp_user: s.username || null, from_email: s.fromEmail || null,
    from_name: str(body.fromName ?? saved.fromName, 100) || null,
    signature: str(body.signature ?? saved.signature, 1000) || null,
    receivers: receivers.join(', ') || null, reply_to: null, updated_by: user?.id || null,
  };
  // Empty password field = keep the saved one
  if (body.password) row.smtp_password = encrypt(cleanPass(body.password, s.host));
  await db().query('INSERT INTO email_settings SET ? ON DUPLICATE KEY UPDATE ?', [row, row]);
  return getEmailSettings();
}

/** The receivers saved with the sender. */
export async function savedReceivers() {
  const r = await settingsRow();
  return r?.receivers ? r.receivers.split(/\s*,\s*/).filter(Boolean) : [];
}

/** Mail server for sending: the saved settings (or unsaved ones from the form, for "Send test"). */
async function mailConfig(override) {
  const r = await settingsRow();
  const saved = await getEmailSettings();
  const s = override ? cleanSmtp(override, saved) : saved;
  const c = {
    host: s.host, port: s.port, security: s.security, user: s.username,
    pass: r?.smtp_password ? decrypt(r.smtp_password) : '',
    fromName: override?.fromName ?? saved.fromName, fromEmail: s.fromEmail, signature: override?.signature ?? saved.signature, enabled: saved.enabled,
  };
  if (override?.password) c.pass = cleanPass(override.password, s.host);
  if (!c.user) throw bad('Set the SMTP username first.');
  if (!c.fromEmail || !EMAIL.test(c.fromEmail)) throw bad('Set the sender email first.');
  if (!c.pass) throw bad('Set the SMTP password first.');
  return c;
}

function transport(c) {
  return nodemailer.createTransport({
    host: c.host, port: c.port,
    secure: c.security === 'ssl', requireTLS: c.security === 'starttls', ignoreTLS: c.security === 'none',
    auth: c.user ? { user: c.user, pass: c.pass } : undefined,
    connectionTimeout: 20000, greetingTimeout: 15000, socketTimeout: 60000,
  });
}

/** A mail server error a person can act on. */
function mailError(e, c) {
  const m = String(e?.message || e);
  if (e?.status) return m;
  if (e?.code === 'EAUTH' || /535|Invalid login|Username and Password not accepted/i.test(m)) {
    return isGmail(c?.host)
      ? 'Gmail did not accept the login. Check the username and use an App password (Google account > Security > 2-Step Verification > App passwords), not the normal Gmail password.'
      : 'The mail server did not accept the login. Check the username and password.';
  }
  if (['ECONNREFUSED', 'ETIMEDOUT', 'ESOCKET', 'ECONNECTION', 'EDNS', 'ENOTFOUND'].includes(e?.code)) return `Could not connect to ${c?.host || 'the mail server'} on port ${c?.port || ''}: check the server name, port and security, and the internet connection (${e.code}).`;
  if (/wrong version number|ssl3_get_record|tls_validate_record_header/i.test(m)) return `Security does not match the port: use STARTTLS with port 587, or SSL with port 465.`;
  return m.slice(0, 450);
}

async function sendMail(c, mail) {
  try {
    const t = transport(c);
    await t.sendMail({
      from: c.fromName ? { name: c.fromName, address: c.fromEmail } : c.fromEmail,
      ...mail,
    });
  } catch (e) {
    throw Object.assign(new Error(mailError(e, c)), { status: 400 });
  }
}

const log = (entry) => db().query('INSERT INTO email_log SET ?', [entry]).catch((e) => console.error('Email log:', e.code || e.message));

/* ===================================================================== Schedules */
const csv = (v, allowed) => String(v || '').split(',').map((x) => x.trim()).filter((x) => allowed.includes(x));

function fromRow(r) {
  return {
    id: r.id, name: r.name, enabled: !!r.enabled, frequency: r.frequency, time: String(r.send_time).slice(0, 5),
    days: csv(r.week_days, DAY_NAMES), monthDay: Number(r.month_day), period: r.period,
    reports: csv(r.reports, REPORT_KEYS), formats: csv(r.formats, FORMATS.map((f) => f.key)), inBody: !!r.in_body,
    recipients: r.recipients || '', cc: r.cc || '', bcc: r.bcc || '', subject: r.subject || '', message: r.message || '',
    armedFrom: r.armed_from, lastSlot: r.last_slot, lastSentAt: r.last_sent_at, lastStatus: r.last_status, lastError: r.last_error,
  };
}

const lastDay = (date) => { const [y, m] = date.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
/** Does the schedule send on this local date? */
function sendsOn(s, date) {
  const wd = weekdayOf(date);
  if (s.frequency === 'daily') return !s.days.length || s.days.includes(wd);
  if (s.frequency === 'weekly') return wd === (s.days[0] || 'Mon');
  const end = lastDay(date);
  return Number(date.slice(8)) === (s.monthDay <= 0 ? end : Math.min(s.monthDay, end));
}
/** The latest planned time at or before now: { date (local), at (Date) } */
function prevSlot(s, now = new Date()) {
  const today = localDate(now);
  for (let i = 0; i <= 62; i++) {
    const d = addDays(today, -i);
    if (!sendsOn(s, d)) continue;
    const at = localToDate(d, s.time);
    if (at <= now) return { date: d, at };
  }
  return null;
}
/** The next planned time after now */
function nextSlot(s, now = new Date()) {
  const today = localDate(now);
  for (let i = 0; i <= 62; i++) {
    const d = addDays(today, i);
    if (!sendsOn(s, d)) continue;
    const at = localToDate(d, s.time);
    if (at > now) return { date: d, at };
  }
  return null;
}

/** Report period for a send day: [from, to] */
export function periodFor(key, date) {
  const monday = addDays(date, -DAY_NAMES.indexOf(weekdayOf(date)));
  const first = `${date.slice(0, 8)}01`;
  switch (key) {
    case 'yesterday': return [addDays(date, -1), addDays(date, -1)];
    case 'this_week': return [monday, date];
    case 'last_week': return [addDays(monday, -7), addDays(monday, -1)];
    case 'last_7': return [addDays(date, -6), date];
    case 'this_month': return [first, date];
    case 'last_month': { const end = addDays(first, -1); return [`${end.slice(0, 8)}01`, end]; }
    case 'last_30': return [addDays(date, -29), date];
    default: return [date, date];
  }
}

const when = (d) => (d ? `${shortDay(d)} · ${timeLabel(d)}` : null);
function describe(s) {
  const t = timeLabel(localToDate(localDate(), s.time));
  if (s.frequency === 'daily') return `Every ${s.days.length && s.days.length < 7 ? s.days.join(', ') : 'day'} at ${t}`;
  if (s.frequency === 'weekly') return `Every ${s.days[0] || 'Mon'} at ${t}`;
  return `Every month on the ${s.monthDay <= 0 ? 'last day' : `${s.monthDay}${['th', 'st', 'nd', 'rd'][(s.monthDay % 100 > 10 && s.monthDay % 100 < 14) || s.monthDay % 10 > 3 ? 0 : s.monthDay % 10]}`} at ${t}`;
}

export async function listSchedules() {
  const rows = await q('SELECT * FROM email_schedules WHERE project_id = 1 ORDER BY name, id');
  return rows.map((r) => {
    const s = fromRow(r);
    const next = s.enabled ? nextSlot(s) : null;
    return {
      ...s, when: describe(s), next: next ? when(next.at) : null,
      nextPeriod: next ? periodFor(s.period, next.date) : null, lastSent: when(s.lastSentAt),
    };
  });
}

function cleanSchedule(body = {}) {
  const frequency = FREQUENCIES.some((f) => f.key === body.frequency) ? body.frequency : 'daily';
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(body.time || '')) ? body.time : null;
  if (!time) throw bad('Choose the time to send, e.g. 18:00.');
  let days = (Array.isArray(body.days) ? body.days : []).filter((d) => DAY_NAMES.includes(d));
  days = DAY_NAMES.filter((d) => days.includes(d));
  if (frequency === 'weekly' && days.length !== 1) throw bad('Every week: choose the one day to send.');
  const monthDay = Number(body.monthDay ?? 1);
  if (frequency === 'monthly' && (!Number.isInteger(monthDay) || monthDay < 0 || monthDay > 31)) throw bad('Every month: choose a day from 1 to 31, or the last day.');
  const reports = (Array.isArray(body.reports) ? body.reports : []).filter((k) => REPORT_KEYS.includes(k));
  if (!reports.length) throw bad('Choose at least one report to send.');
  const formats = (Array.isArray(body.formats) ? body.formats : []).filter((k) => FORMATS.some((f) => f.key === k));
  if (!formats.length && !body.inBody) throw bad('Attach the reports (PDF, Excel or CSV) or show them in the email, or both.');
  const name = str(body.name, 100);
  if (!name) throw bad('Give the schedule a name, e.g. "Daily report to the librarian".');
  const to = emailList(body.recipients, 'To'); // empty = all receivers saved with the sender
  const cc = emailList(body.cc, 'Cc');
  const bcc = emailList(body.bcc, 'Bcc');
  if (to.length + cc.length + bcc.length > 80) throw bad('At most 80 people in one schedule.');
  return {
    name, enabled: body.enabled === false ? 0 : 1, frequency, send_time: `${time}:00`,
    week_days: frequency === 'monthly' ? null : days.join(',') || null,
    month_day: frequency === 'monthly' ? monthDay : 1,
    period: PERIODS.some((p) => p.key === body.period) ? body.period : 'today',
    reports: reports.join(','), formats: formats.join(','), in_body: body.inBody ? 1 : 0,
    recipients: to.join(', '), cc: cc.join(', ') || null, bcc: bcc.join(', ') || null,
    subject: str(body.subject, 200) || null, message: str(body.message, 2000) || null,
  };
}

/** Saving a schedule starts it from now: a time already past today is not sent straight away. */
export async function saveSchedule(user, id, body) {
  const row = { ...cleanSchedule(body), armed_from: new Date() };
  if (id) {
    const [r] = await db().query('UPDATE email_schedules SET ? WHERE id = ? AND project_id = 1', [row, Number(id)]);
    if (!r.affectedRows) throw bad('Schedule not found.', 404);
    return Number(id);
  }
  const [r] = await db().query('INSERT INTO email_schedules SET ?', [{ ...row, project_id: 1, created_by: user?.id || null }]);
  return r.insertId;
}

export async function setScheduleOn(id, on) {
  const [r] = await db().query('UPDATE email_schedules SET enabled = ?, armed_from = IF(?, ?, armed_from) WHERE id = ? AND project_id = 1', [on ? 1 : 0, on ? 1 : 0, new Date(), Number(id)]);
  if (!r.affectedRows) throw bad('Schedule not found.', 404);
}

export async function deleteSchedule(id) {
  const [r] = await db().query('DELETE FROM email_schedules WHERE id = ? AND project_id = 1', [Number(id)]);
  if (!r.affectedRows) throw bad('Schedule not found.', 404);
}

export async function emailLog(limit = 40) {
  const rows = await q('SELECT l.*, s.name schedule_name FROM email_log l LEFT JOIN email_schedules s ON s.id = l.schedule_id ORDER BY l.id DESC LIMIT ?', [limit]);
  return rows.map((r) => ({
    id: r.id, kind: r.kind, schedule: r.schedule_name || (r.kind === 'test' ? 'Test email' : null), to: r.recipients, subject: r.subject,
    period: r.period_from ? (r.period_from === r.period_to ? r.period_from : `${r.period_from} to ${r.period_to}`) : null,
    status: r.status, error: r.error, by: r.sent_by || 'Scheduler', at: when(r.created_at),
  }));
}

/* ===================================================================== The email */
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const isNum = (c) => ['int', 'dec', 'hours', 'money', 'pct'].includes(c.type);
const MAX_BODY_ROWS = 40;
const TONE_BG = { red: '#fdecee', amber: '#fdf3dc', green: '#e6f4ec' };

function tableHtml(r) {
  if (!r.rows.length) return '<p style="color:#666;font-size:13px;margin:6px 0 0">Nothing in this period.</p>';
  const th = (c) => `<th style="background:#2b2b2b;color:#fff;font-weight:600;padding:6px 8px;font-size:12px;text-align:${isNum(c) ? 'right' : 'left'};white-space:nowrap">${esc(c.label)}</th>`;
  const td = (c, v, bold) => `<td style="padding:5px 8px;border-bottom:1px solid #e6e6e6;font-size:12px;text-align:${isNum(c) ? 'right' : 'left'};${bold ? 'font-weight:700;' : ''}white-space:nowrap">${esc(shown(c, v))}</td>`;
  const rows = r.rows.slice(0, MAX_BODY_ROWS).map((row) => `<tr style="background:${TONE_BG[row._tone] || '#fff'}">${r.columns.map((c, i) => td(c, row[c.key], i === 0)).join('')}</tr>`).join('');
  const more = r.rows.length > MAX_BODY_ROWS ? `<tr><td colspan="${r.columns.length}" style="padding:6px 8px;font-size:12px;color:#666">… ${r.rows.length - MAX_BODY_ROWS} more rows in the attachment</td></tr>` : '';
  const total = `<tr style="background:#f1f1f1">${r.columns.map((c) => td(c, r.total[c.key], true)).join('')}</tr>`;
  return `<div style="overflow-x:auto"><table cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-top:8px;min-width:60%">
<thead><tr>${r.columns.map(th).join('')}</tr></thead><tbody>${rows}${more}${total}</tbody></table></div>`;
}

function fill(template, vars) {
  return String(template).replace(/\{(project|period|date|name)\}/g, (_m, k) => vars[k] ?? '');
}

/**
 * Builds and sends one schedule's email for a send day.
 * kind: scheduled | manual. Returns { subject, to, period }.
 */
async function sendSchedule(s, date, { kind, user } = {}) {
  const c = await mailConfig();
  const [from, to] = periodFor(s.period, date);
  const p = await getProject();
  const reps = [];
  for (const k of s.reports) reps.push(await report(k, from, to));
  const periodLabel = reps[0]?.periodLabel || `${from} to ${to}`;
  const vars = { project: p.name, period: periodLabel, date: shortDay(`${date}T12:00:00Z`), name: s.name };
  const subject = fill(s.subject || '{project} · {name} · {period}', vars).slice(0, 240);

  const attachments = [];
  for (const r of reps) {
    for (const f of s.formats) {
      if (f === 'pdf') attachments.push({ filename: fileName(r, 'pdf'), content: await pdfBuffer(r), contentType: 'application/pdf' });
      if (f === 'xlsx') attachments.push({ filename: fileName(r, 'xlsx'), content: await xlsxBuffer(r), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      if (f === 'csv') attachments.push({ filename: fileName(r, 'csv'), content: csvText(r), contentType: 'text/csv; charset=utf-8' });
    }
  }

  const message = s.message ? fill(s.message, vars) : '';
  const listed = reps.map((r) => `<li><b>${esc(r.title)}</b> <span style="color:#666">— ${esc(r.question)}</span></li>`).join('');
  const sections = s.inBody ? reps.map((r) => `
<div style="margin:22px 0 0">
  <div style="font-size:15px;font-weight:700;color:#111">${esc(r.title)}</div>
  <div style="font-size:12px;color:#666">${esc(r.question)} · ${esc(r.periodLabel)}</div>
  ${tableHtml(r)}
  ${(r.notes || []).length ? `<div style="font-size:11px;color:#777;margin-top:6px">${r.notes.map(esc).join('<br>')}</div>` : ''}
</div>`).join('') : '';
  const fmtNames = s.formats.map((f) => FORMATS.find((x) => x.key === f)?.label).filter(Boolean).join(', ');
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f5f5f5">
<div style="max-width:900px;margin:0 auto;padding:20px;font-family:'Segoe UI',Arial,sans-serif;color:#1b1b1b">
<div style="background:#fff;border:1px solid #e3e3e3;border-radius:10px;padding:20px">
  <div style="font-size:12px;color:#b3001b;font-weight:700;letter-spacing:.04em;text-transform:uppercase">${esc(p.name)}</div>
  <div style="font-size:19px;font-weight:700;margin-top:2px">${esc(s.name)}</div>
  <div style="font-size:13px;color:#555;margin-top:2px">${esc(periodLabel)}</div>
  ${message ? `<p style="font-size:14px;line-height:1.5;white-space:pre-line;margin:14px 0 0">${esc(message)}</p>` : ''}
  <ul style="font-size:13px;line-height:1.6;padding-left:18px;margin:14px 0 0">${listed}</ul>
  ${attachments.length ? `<div style="font-size:12px;color:#666;margin-top:6px">Attached: ${esc(fmtNames)} (${attachments.length} file${attachments.length > 1 ? 's' : ''}).</div>` : ''}
  ${sections}
  ${c.signature ? `<p style="font-size:13px;line-height:1.5;white-space:pre-line;margin:22px 0 0;color:#333">${esc(c.signature)}</p>` : ''}
</div>
<div style="font-size:11px;color:#999;text-align:center;margin-top:10px">Sent by Data Entry Monitor · ${esc(nowLabel())} (${esc(TZ)}) · ${kind === 'scheduled' ? esc(describe(s)) : 'sent by hand'}</div>
</div></body></html>`;
  const text = [`${p.name} — ${s.name}`, periodLabel, '', message, '', ...reps.map((r) => `• ${r.title}`), '', c.signature].filter((x) => x !== undefined).join('\n');

  const rcpt = s.recipients || (await savedReceivers()).join(', ');
  if (!rcpt) throw bad('No receivers: add receiver emails in Mail settings, or in this schedule.');
  const entry = {
    schedule_id: s.id || null, kind, recipients: [rcpt, s.cc && `cc ${s.cc}`, s.bcc && `bcc ${s.bcc}`].filter(Boolean).join('; ').slice(0, 2000),
    subject, reports: s.reports.join(','), period_from: from, period_to: to, sent_by: user?.id || null,
  };
  try {
    await sendMail(c, { to: rcpt, cc: s.cc || undefined, bcc: s.bcc || undefined, subject, html, text, attachments });
    await log({ ...entry, status: 'sent' });
    return { subject, to: rcpt, period: [from, to] };
  } catch (e) {
    await log({ ...entry, status: 'failed', error: e.message.slice(0, 500) });
    throw e;
  }
}

/** "Send now": sends the schedule for today (its period counted from today), whatever the day. */
export async function sendScheduleNow(user, id) {
  const r = await one('SELECT * FROM email_schedules WHERE id = ? AND project_id = 1', [Number(id)]);
  if (!r) throw bad('Schedule not found.', 404);
  const s = fromRow(r);
  try {
    const out = await sendSchedule(s, localDate(), { kind: 'manual', user });
    await db().query("UPDATE email_schedules SET last_sent_at = UTC_TIMESTAMP(), last_status = 'sent', last_error = NULL WHERE id = ?", [s.id]);
    return out;
  } catch (e) {
    await db().query("UPDATE email_schedules SET last_status = 'failed', last_error = ? WHERE id = ?", [e.message.slice(0, 500), s.id]);
    throw e;
  }
}

/** A short test email, with the settings on the form (saved or not). */
export async function sendTestEmail(user, body = {}) {
  const c = await mailConfig(body.settings);
  const typed = emailList(body.to, 'Send test to', { max: 50 });
  const to = typed.length ? typed : emailList((body.settings?.receivers || await savedReceivers()).join(','), 'Receivers', { required: true });
  const p = await getProject();
  const subject = `Test email from ${p.name}`;
  const html = `<div style="font-family:'Segoe UI',Arial,sans-serif;font-size:14px;color:#1b1b1b">
<p>This is a test email from <b>${esc(p.name)}</b> (Data Entry Monitor).</p>
<p>Email sending works (${esc(c.host)}). Scheduled reports will be sent from <b>${esc(c.fromEmail)}</b>.</p>
${c.signature ? `<p style="white-space:pre-line">${esc(c.signature)}</p>` : ''}
<p style="color:#888;font-size:12px">Sent ${esc(nowLabel())} by ${esc(user?.name || 'admin')}.</p></div>`;
  try {
    await sendMail(c, { to: to.join(', '), subject, html, text: `This is a test email from ${p.name}. Email sending works.` });
    await log({ kind: 'test', recipients: to.join(', '), subject, status: 'sent', sent_by: user?.id || null });
  } catch (e) {
    await log({ kind: 'test', recipients: to.join(', '), subject, status: 'failed', error: e.message.slice(0, 500), sent_by: user?.id || null });
    throw e;
  }
  return { to };
}

/* ===================================================================== Every minute */
let busy = false;
/** Sends every schedule whose planned time has come and was not handled yet. */
export async function emailTick(now = new Date()) {
  if (busy) return;
  busy = true;
  try {
    const cfg = await settingsRow();
    if (!cfg?.enabled || !cfg.from_email || !cfg.smtp_user || !cfg.smtp_password) return;
    const rows = await q('SELECT * FROM email_schedules WHERE project_id = 1 AND enabled = 1');
    for (const r of rows) {
      const s = fromRow(r);
      const slot = prevSlot(s, now);
      if (!slot) continue;
      const handled = Math.max(new Date(r.armed_from).getTime(), r.last_slot ? new Date(r.last_slot).getTime() : 0);
      if (slot.at.getTime() <= handled) continue;
      // Claim this planned time first, so it is sent once even if two checks overlap
      const [claim] = await db().query('UPDATE email_schedules SET last_slot = ? WHERE id = ? AND (last_slot IS NULL OR last_slot < ?)', [slot.at, s.id, slot.at]);
      if (!claim.affectedRows) continue;
      try {
        await sendSchedule(s, slot.date, { kind: 'scheduled' });
        await db().query("UPDATE email_schedules SET last_sent_at = UTC_TIMESTAMP(), last_status = 'sent', last_error = NULL WHERE id = ?", [s.id]);
        console.log(`Email report "${s.name}" sent to ${s.recipients || 'all receivers'}`);
      } catch (e) {
        await db().query("UPDATE email_schedules SET last_status = 'failed', last_error = ? WHERE id = ?", [String(e.message).slice(0, 500), s.id]);
        console.error(`Email report "${s.name}" failed: ${e.message}`);
      }
    }
  } finally {
    busy = false;
  }
}

/** Everything the Email reports screen needs. */
export async function emailOverview() {
  const [settings, schedules, logRows] = await Promise.all([getEmailSettings(), listSchedules(), emailLog()]);
  return {
    settings, schedules, log: logRows, timezone: TZ,
    reports: REPORTS, periods: PERIODS, frequencies: FREQUENCIES, formats: FORMATS, days: DAY_NAMES,
  };
}
