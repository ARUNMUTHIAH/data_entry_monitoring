// Admin reports (Reports page). Each report is one simple table for a period, with a total row.
// The same data is shown on screen and downloaded as CSV, so the two always agree.
//
// Column types: text | int | hours (seconds) | money | pct | time
import { db } from './db.js';
import { getProject, projectDays } from './shift.js';
import { localDate, hourDec, decLabel, shortDay, dayMonth, sqlLocalDate, daysBetween } from './time.js';
import { BASIS_COLS, BASIS_JOIN, basisOf, payDue } from './pay.js';
import { FLAG_LABEL } from './workflow.js';
import { csvCell } from './security.js';

const q = async (sql, params = []) => (await db().query(sql, params))[0];
const n = (v) => Number(v || 0);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ACCEPTED = "('accepted','exported','loaded')";
const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);

export const REPORTS = [
  { key: 'work', title: 'Work done by operator', question: 'Who did how much work, and how well?' },
  { key: 'daily', title: 'Day by day', question: 'How much was done each day, and was the target met?' },
  { key: 'attendance', title: 'Attendance', question: 'Who came, who was late or absent, and the real working hours.' },
  { key: 'quality', title: 'Quality and review', question: 'Which mistakes each operator makes, and how many records were sent back.' },
  { key: 'payment', title: 'Payment', question: 'What each person earned, what was paid, and what is still due.' },
  { key: 'contractor', title: 'By contractor', question: 'The work and the money, added up for each contractor.' },
];

/** Period from the query, default this month up to today. */
function period(from, to) {
  const today = localDate();
  const t = DATE.test(to || '') ? (to > today ? today : to) : today;
  const f = DATE.test(from || '') ? from : `${t.slice(0, 8)}01`;
  if (f > t) throw bad('The "from" date is after the "to" date.');
  if (daysBetween(f, t) > 400) throw bad('Choose a period of at most about a year.');
  return { from: f, to: t, label: f === t ? shortDay(`${f}T12:00:00Z`) : `${dayMonth(`${f}T12:00:00Z`)} to ${dayMonth(`${t}T12:00:00Z`)} ${t.slice(0, 4)}` };
}

const operators = () => q(`SELECT u.code id, u.full_name name, u.status, o.daily_target, o.joined_on, ${BASIS_COLS}
  FROM users u JOIN operators o ON o.user_code = u.code ${BASIS_JOIN} WHERE u.role = 'operator' ORDER BY u.full_name`);

/** One row per operator per day worked: times from the day's segments (up to the minute). */
const workDays = (f, t) => q(
  `SELECT a.operator_code id, a.work_date d, a.login_at, a.logout_at, a.late_minutes, a.left_early, a.end_note,
          COALESCE(SUM(CASE WHEN s.kind = 'entering' THEN TIMESTAMPDIFF(SECOND, s.started_at, COALESCE(s.ended_at, UTC_TIMESTAMP())) END), 0) work,
          COALESCE(SUM(CASE WHEN s.kind IN ('break','lunch','idle') THEN TIMESTAMPDIFF(SECOND, s.started_at, COALESCE(s.ended_at, UTC_TIMESTAMP())) END), 0) brk,
          0 idle
   FROM attendance_days a LEFT JOIN activity_segments s ON s.attendance_id = a.id
   WHERE a.work_date BETWEEN ? AND ? AND a.login_at IS NOT NULL AND a.status = 'present'
   GROUP BY a.id`, [f, t]);

/** Books entered in the period, per operator (and how many of them are accepted now). */
const booksBy = (f, t, group) => q(
  `SELECT ${group} g, COUNT(*) entered, SUM(status IN ${ACCEPTED}) accepted, SUM(flag_count > 0) flagged, SUM(flag_count = 0) clean
   FROM books WHERE ${sqlLocalDate('created_at')} BETWEEN ? AND ? GROUP BY g`, [f, t]);

const keyBy = (rows, k = 'g') => Object.fromEntries(rows.map((r) => [r[k], r]));
const sumOf = (rows, k) => rows.reduce((a, r) => a + n(r[k]), 0);
/** Operators to list: active ones, plus anyone who did something in the period. */
const listed = (ops, ...active) => ops.filter((o) => o.status !== 'disabled' || active.some((m) => m[o.id]));

/* ===================================================================== The reports */
async function work(P) {
  const [ops, days, books] = await Promise.all([operators(), workDays(P.from, P.to), booksBy(P.from, P.to, 'operator_id')]);
  const b = keyBy(books);
  const byOp = {};
  for (const d of days) (byOp[d.id] ||= []).push(d);
  const rows = listed(ops, b, byOp).map((o) => {
    const mine = byOp[o.id] || []; const x = b[o.id] || {};
    const sec = sumOf(mine, 'work');
    return {
      name: o.name, basis: basisOf(o).label, days: mine.length, work: sec,
      entered: n(x.entered), accepted: n(x.accepted), flagged: n(x.flagged),
      rft: pct(n(x.clean), n(x.entered)), perHour: sec >= 600 ? Math.round((n(x.entered) / (sec / 3600)) * 10) / 10 : null,
    };
  });
  const T = { name: 'Total', days: sumOf(rows, 'days'), work: sumOf(rows, 'work'), entered: sumOf(rows, 'entered'), accepted: sumOf(rows, 'accepted'), flagged: sumOf(rows, 'flagged') };
  T.rft = pct(T.entered - T.flagged, T.entered);
  T.perHour = T.work >= 600 ? Math.round((T.entered / (T.work / 3600)) * 10) / 10 : null;
  return {
    columns: [
      { key: 'name', label: 'Operator name' }, { key: 'basis', label: 'Employment type' }, { key: 'days', label: 'Days present', type: 'int' },
      { key: 'work', label: 'Active work hours', type: 'hours' }, { key: 'entered', label: 'Books entered', type: 'int' },
      { key: 'accepted', label: 'Approved by reviewer', type: 'int' }, { key: 'flagged', label: 'Books with errors', type: 'int' },
      { key: 'rft', label: 'Error-free %', type: 'pct', good: 95 }, { key: 'perHour', label: 'Speed (books / hour)', type: 'dec' },
    ],
    rows, total: T,
    notes: ['Employment type = how the person works with us (through a contractor, office referral, own contract or company staff).',
      'Active work hours = time actually spent entering books. Breaks are not counted.',
      'Approved by reviewer = books entered in this period that the reviewer has accepted. Books with errors = books a check flagged when saved.',
      'Error-free % = share of books saved with no error at all (goal 95%). Speed = books entered for each active work hour.'],
  };
}

async function daily(P) {
  const p = await getProject();
  const [ops, days, books] = await Promise.all([operators(), workDays(P.from, P.to), booksBy(P.from, P.to, sqlLocalDate('created_at'))]);
  const b = keyBy(books);
  const target = Object.fromEntries(ops.map((o) => [o.id, n(o.daily_target) || p.targets.daily]));
  const list = projectDays(p, P.to).filter((d) => d.date >= P.from);
  const dates = list.length ? list : [{ date: P.from, off: false }];
  const rows = dates.map((d) => {
    const here = days.filter((x) => x.d === d.date); const x = b[d.date] || {};
    const tgt = here.reduce((a, r) => a + (target[r.id] || 0), 0);
    const entered = n(x.entered);
    return {
      date: `${shortDay(`${d.date}T12:00:00Z`)}${d.off ? ' (day off)' : ''}`, present: here.length, work: sumOf(here, 'work'),
      entered, accepted: n(x.accepted), flagged: n(x.flagged), target: tgt || null,
      met: !here.length ? (d.off ? 'Day off' : 'Nobody worked') : !tgt ? '—' : entered >= tgt ? 'Yes' : `No, ${tgt - entered} short`,
      _tone: !here.length || !tgt ? '' : entered >= tgt ? 'green' : 'red',
    };
  }).reverse();
  const T = { date: 'Total', present: sumOf(rows, 'present'), work: sumOf(rows, 'work'), entered: sumOf(rows, 'entered'), accepted: sumOf(rows, 'accepted'), flagged: sumOf(rows, 'flagged'), target: sumOf(rows, 'target') };
  const metDays = rows.filter((r) => r._tone === 'green').length; const counted = rows.filter((r) => r._tone).length;
  T.met = counted ? `${metDays} of ${counted} days` : '—';
  return {
    columns: [
      { key: 'date', label: 'Date' }, { key: 'present', label: 'Operators present', type: 'int' }, { key: 'work', label: 'Active work hours', type: 'hours' },
      { key: 'entered', label: 'Books entered', type: 'int' }, { key: 'accepted', label: 'Approved by reviewer', type: 'int' }, { key: 'flagged', label: 'Books with errors', type: 'int' },
      { key: 'target', label: 'Target', type: 'int' }, { key: 'met', label: 'Target met?' },
    ],
    rows, total: T,
    notes: [`Target = the daily target of each operator who worked that day (${p.targets.daily} a day unless set for the person). Newest day first.`],
  };
}

async function attendance(P) {
  const p = await getProject();
  const [ops, days] = await Promise.all([operators(), workDays(P.from, P.to)]);
  const byOp = {};
  for (const d of days) (byOp[d.id] ||= []).push(d);
  const working = projectDays(p, P.to).filter((d) => d.date >= P.from && !d.off).map((d) => d.date);
  const rows = listed(ops, byOp).map((o) => {
    const mine = byOp[o.id] || [];
    const joined = o.joined_on && o.joined_on > P.from ? o.joined_on : P.from;
    const due = working.filter((d) => d >= joined).length; // working days since the person joined
    const present = new Set(mine.map((d) => d.d)).size;
    const logins = mine.map((d) => hourDec(d.login_at));
    return {
      name: o.name, workingDays: due, present, absent: Math.max(0, due - mine.filter((d) => working.includes(d.d)).length),
      late: mine.filter((d) => d.late_minutes > 0).length, lateMin: sumOf(mine, 'late_minutes'),
      avgLogin: logins.length ? decLabel(logins.reduce((a, h) => a + h, 0) / logins.length) : '—',
      leftEarly: mine.filter((d) => d.left_early).length, noLogout: mine.filter((d) => /^No logout/.test(d.end_note || '')).length,
      work: sumOf(mine, 'work'), brk: sumOf(mine, 'brk'), idle: sumOf(mine, 'idle'),
      _tone: due && present / due < 0.8 ? 'red' : '',
    };
  });
  const T = { name: 'Total' };
  for (const k of ['workingDays', 'present', 'absent', 'late', 'lateMin', 'leftEarly', 'noLogout', 'work', 'brk', 'idle']) T[k] = sumOf(rows, k);
  T.avgLogin = '';
  return {
    columns: [
      { key: 'name', label: 'Operator' }, { key: 'workingDays', label: 'Working days', type: 'int' }, { key: 'present', label: 'Present', type: 'int' },
      { key: 'absent', label: 'Absent', type: 'int', warn: true }, { key: 'late', label: 'Late days', type: 'int', warn: true }, { key: 'lateMin', label: 'Late minutes', type: 'int' },
      { key: 'avgLogin', label: 'Average login', type: 'time' }, { key: 'leftEarly', label: 'Left early', type: 'int', warn: true }, { key: 'noLogout', label: 'No logout', type: 'int', warn: true },
      { key: 'work', label: 'Working hours', type: 'hours' }, { key: 'brk', label: 'Break', type: 'hours' },
    ],
    rows, total: T,
    notes: ['Working days = shift days in the period from the day the person joined (days off are not counted). Red = present on less than 80% of them.',
      '"No logout" = the day was closed by the system at the last activity.'],
  };
}

const FLAG_COLS = ['isbn', 'spelling', 'ddc', 'empty', 'duplicate', 'format'];
async function quality(P) {
  const [ops, books, flags, sent] = await Promise.all([
    operators(), booksBy(P.from, P.to, 'operator_id'),
    q(`SELECT b.operator_id g, f.flag_type t, COUNT(*) c FROM book_flags f JOIN books b ON b.id = f.book_id
       WHERE ${sqlLocalDate('f.created_at')} BETWEEN ? AND ? GROUP BY g, t`, [P.from, P.to]),
    q(`SELECT operator_code g, COUNT(*) c, SUM(status = 'waiting') waiting FROM send_backs WHERE ${sqlLocalDate('sent_at')} BETWEEN ? AND ? GROUP BY g`, [P.from, P.to]),
  ]);
  const b = keyBy(books); const s = keyBy(sent);
  const fl = {};
  for (const f of flags) {
    const k = FLAG_COLS.includes(f.t) ? f.t : 'other';
    const m = (fl[f.g] ||= {});
    m[k] = (m[k] || 0) + n(f.c);
  }
  const rows = listed(ops, b, fl, s).map((o) => {
    const x = b[o.id] || {}; const f = fl[o.id] || {};
    const top = Object.entries(f).sort((a2, b2) => b2[1] - a2[1])[0];
    return {
      name: o.name, entered: n(x.entered), rft: pct(n(x.clean), n(x.entered)),
      ...Object.fromEntries([...FLAG_COLS, 'other'].map((k) => [k, f[k] || 0])),
      sentBack: n(s[o.id]?.c), waiting: n(s[o.id]?.waiting),
      most: top ? FLAG_LABEL[top[0]] || top[0] : '—',
    };
  });
  const T = { name: 'Total', most: '' };
  for (const k of ['entered', ...FLAG_COLS, 'other', 'sentBack', 'waiting']) T[k] = sumOf(rows, k);
  T.rft = pct(sumOf(books, 'clean'), T.entered);
  return {
    columns: [
      { key: 'name', label: 'Operator name' }, { key: 'entered', label: 'Books entered', type: 'int' }, { key: 'rft', label: 'Error-free %', type: 'pct', good: 95 },
      ...FLAG_COLS.map((k) => ({ key: k, label: FLAG_LABEL[k] || k, type: 'int', warn: true })),
      { key: 'other', label: 'Other', type: 'int' }, { key: 'sentBack', label: 'Sent back', type: 'int', warn: true }, { key: 'waiting', label: 'Not fixed yet', type: 'int', warn: true },
      { key: 'most', label: 'Most common mistake' },
    ],
    rows, total: T,
    notes: ['Each number is how many times a check flagged that kind of problem on the operator\'s records in this period.',
      'Use "Most common mistake" for coaching. "Not fixed yet" = sent back and still waiting for the operator.'],
  };
}

async function payment(P) {
  const [d, paidIn] = await Promise.all([
    payDue(P.to),
    q(`SELECT operator_code g, SUM(amount) a FROM pay_payments WHERE project_id = 1 AND cancelled_at IS NULL AND ${sqlLocalDate('approved_at')} BETWEEN ? AND ? GROUP BY g`, [P.from, P.to]),
  ]);
  const pin = keyBy(paidIn);
  const rows = d.groups.flatMap((g) => g.rows.map((r) => ({
    name: r.name, group: g.title, terms: r.basis.terms.label === 'Not set' ? (r.basis.engagement === 'staff' ? 'On payroll' : 'Not set') : r.basis.terms.label,
    earned: r.payType ? r.earned : null, paidPeriod: n(pin[r.id]?.a), paid: r.paid, due: r.payType ? Math.max(0, r.due) : null,
    status: r.status.label, _tone: r.status.key === 'due' || r.status.key === 'part' ? 'amber' : r.status.key === 'notset' ? 'red' : '',
  })));
  const T = { name: 'Total', group: '', terms: '', earned: sumOf(rows, 'earned'), paidPeriod: sumOf(rows, 'paidPeriod'), paid: sumOf(rows, 'paid'), due: sumOf(rows, 'due'), status: '' };
  return {
    columns: [
      { key: 'name', label: 'Person' }, { key: 'group', label: 'Contractor / basis' }, { key: 'terms', label: 'Pay terms' },
      { key: 'earned', label: `Earned up to ${dayMonth(`${P.to}T12:00:00Z`)}`, type: 'money' }, { key: 'paidPeriod', label: 'Paid in this period', type: 'money' },
      { key: 'paid', label: 'Paid in total', type: 'money' }, { key: 'due', label: 'Due now', type: 'money' }, { key: 'status', label: 'Status' },
    ],
    rows, total: T,
    notes: ['Earned = all work up to the "to" date on each person\'s pay terms. Due = earned minus everything paid. Approve payments in Contractor payment.'],
  };
}

async function contractor(P) {
  const [ops, days, books, d, paidIn] = await Promise.all([
    operators(), workDays(P.from, P.to), booksBy(P.from, P.to, 'operator_id'), payDue(P.to),
    q(`SELECT operator_code g, SUM(amount) a FROM pay_payments WHERE project_id = 1 AND cancelled_at IS NULL AND ${sqlLocalDate('approved_at')} BETWEEN ? AND ? GROUP BY g`, [P.from, P.to]),
  ]);
  const b = keyBy(books); const pin = keyBy(paidIn);
  const due = Object.fromEntries(d.groups.flatMap((g) => g.rows).map((r) => [r.id, r]));
  const groups = new Map();
  for (const o of ops) {
    const bs = basisOf(o);
    const key = bs.engagement === 'contractor' ? `c:${bs.contractorId || 0}` : bs.engagement;
    const title = bs.engagement === 'contractor' ? (bs.contractor || 'Contractor not given') : bs.engagementLabel;
    const g = groups.get(key) || { name: title, people: 0, days: 0, work: 0, entered: 0, accepted: 0, earned: 0, paidPeriod: 0, due: 0 };
    const mine = days.filter((x) => x.id === o.id);
    if (o.status === 'disabled' && !mine.length && !b[o.id]) continue;
    g.people += 1; g.days += mine.length; g.work += sumOf(mine, 'work');
    g.entered += n(b[o.id]?.entered); g.accepted += n(b[o.id]?.accepted);
    g.earned += n(due[o.id]?.earned); g.paidPeriod += n(pin[o.id]?.a); g.due += Math.max(0, n(due[o.id]?.due));
    groups.set(key, g);
  }
  const rows = [...groups.values()].sort((a, b2) => a.name.localeCompare(b2.name));
  const T = { name: 'Total' };
  for (const k of ['people', 'days', 'work', 'entered', 'accepted', 'earned', 'paidPeriod', 'due']) T[k] = sumOf(rows, k);
  return {
    columns: [
      { key: 'name', label: 'Contractor / basis' }, { key: 'people', label: 'People', type: 'int' }, { key: 'days', label: 'Person-days worked', type: 'int' },
      { key: 'work', label: 'Working hours', type: 'hours' }, { key: 'entered', label: 'Books entered', type: 'int' }, { key: 'accepted', label: 'Accepted', type: 'int' },
      { key: 'earned', label: `Earned up to ${dayMonth(`${P.to}T12:00:00Z`)}`, type: 'money' }, { key: 'paidPeriod', label: 'Paid in this period', type: 'money' }, { key: 'due', label: 'Due now', type: 'money' },
    ],
    rows, total: T,
    notes: ['Work columns are for the period. Earned and due are up to the "to" date. People referred by office staff, on their own contract, or company staff are listed as their own lines.'],
  };
}

const BUILD = { work, daily, attendance, quality, payment, contractor };

/** One report for a period: { key, title, question, period, columns, rows, total, notes } */
export async function report(kind, from, to) {
  const def = REPORTS.find((r) => r.key === kind);
  if (!def) throw bad('Unknown report.', 404);
  const P = period(from, to);
  const p = await getProject();
  return { ...def, project: p.name, from: P.from, to: P.to, periodLabel: P.label, generated: `${shortDay(new Date())}`, ...(await BUILD[kind](P)) };
}

/* ===================================================================== CSV */
const cell = csvCell; // safe CSV cells (formula injection): see security.js
const plain = (c, v) => {
  if (v === null || v === undefined) return '';
  if (c.type === 'hours') return (Math.round((n(v) / 3600) * 100) / 100).toFixed(2);
  if (c.type === 'money') return n(v).toFixed(2);
  return v;
};
export async function reportCsv(kind, from, to, res) {
  const r = await report(kind, from, to);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${r.key}-report-${r.from}-to-${r.to}.csv"`);
  res.send(csvText(r));
}

/** A report (from report()) as CSV text for Excel, with a BOM. Also used for email attachments. */
export function csvText(r) {
  const head = r.columns.map((c) => (c.type === 'hours' ? `${c.label} (h)` : c.type === 'money' ? `${c.label} (Rs)` : c.type === 'pct' ? `${c.label} (%)` : c.label));
  const lines = [
    cell(`${r.title} · ${r.project} · ${r.periodLabel}`),
    head.map(cell).join(','),
    ...r.rows.map((row) => r.columns.map((c) => cell(plain(c, row[c.key]))).join(',')),
    r.columns.map((c) => cell(plain(c, r.total[c.key]))).join(','),
  ];
  return `﻿${lines.join('\r\n')}\r\n`;
}
