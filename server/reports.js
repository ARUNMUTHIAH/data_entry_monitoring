// Admin reports (Reports page). Each report is one simple table for a period, with a total row.
// The same data is shown on screen and downloaded as CSV, so the two always agree.
//
// Column types: text | int | hours (seconds) | money | pct | time
import { db } from './db.js';
import { getProject, projectDays, earlyMinutes, sessionsOf, shiftTimes, idleNowSql, IDLE_AFTER_MIN } from './shift.js';
import { localDate, hourDec, decLabel, shortDay, dayMonth, sqlLocalDate, daysBetween, timeLabel } from './time.js';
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
  { key: 'work', perPerson: true, title: 'Work done by operator', question: 'Who did how much work, and how well?' },
  { key: 'daily', title: 'Day by day', question: 'How much was done each day, and was the target met?' },
  { key: 'attendance', perPerson: true, title: 'Attendance', question: 'Who came, who was late or absent, and the real working hours.' },
  { key: 'logins', perPerson: true, title: 'Logins and logouts', question: 'When each person logged in and out each day, and who left early.' },
  { key: 'quality', perPerson: true, title: 'Quality and review', question: 'Which mistakes each operator makes, and how many records were sent back.' },
  { key: 'payment', perPerson: true, title: 'Payment', question: 'What each person earned, what was paid, and what is still due.' },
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

/** Operators (only P.op when a report is for one person). */
const operators = (P) => q(`SELECT u.code id, u.full_name name, u.status, o.daily_target, o.joined_on, ${BASIS_COLS}
  FROM users u JOIN operators o ON o.user_code = u.code ${BASIS_JOIN} WHERE u.role = 'operator'${P?.op ? ' AND u.code = ?' : ''} ORDER BY u.full_name`, P?.op ? [P.op] : []);

/** One row per operator per day worked: times from the day's segments (up to the minute). */
const workDays = (f, t, op) => q(
  `SELECT a.operator_code id, a.work_date d, a.login_at, a.logout_at, a.late_minutes, a.left_early, a.end_note,
          COALESCE(SUM(CASE WHEN s.kind = 'entering' THEN TIMESTAMPDIFF(SECOND, s.started_at, COALESCE(s.ended_at, UTC_TIMESTAMP())) END), 0) work,
          COALESCE(SUM(CASE WHEN s.kind IN ('break','lunch','idle') THEN TIMESTAMPDIFF(SECOND, s.started_at, COALESCE(s.ended_at, UTC_TIMESTAMP())) END), 0) brk,
          ${idleNowSql('a')} idle
   FROM attendance_days a LEFT JOIN activity_segments s ON s.attendance_id = a.id
   WHERE a.work_date BETWEEN ? AND ? AND a.login_at IS NOT NULL AND a.status = 'present'${op ? ' AND a.operator_code = ?' : ''}
   GROUP BY a.id`, op ? [f, t, op] : [f, t]);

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
  const [ops, days, books] = await Promise.all([operators(P), workDays(P.from, P.to, P.op), booksBy(P.from, P.to, 'operator_id')]);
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
  };
}

async function attendance(P) {
  const p = await getProject();
  const [ops, days] = await Promise.all([operators(P), workDays(P.from, P.to, P.op)]);
  const sessions = await sessionsOf(ops.map((o) => o.id), P.from, P.to);
  const byOp = {};
  for (const d of days) (byOp[d.id] ||= []).push(d);
  const working = projectDays(p, P.to).filter((d) => d.date >= P.from && !d.off).map((d) => d.date);
  const rows = listed(ops, byOp).map((o) => {
    const mine = byOp[o.id] || [];
    const joined = o.joined_on && o.joined_on > P.from ? o.joined_on : P.from;
    const due = working.filter((d) => d >= joined).length; // working days since the person joined
    const present = new Set(mine.map((d) => d.d)).size;
    const logins = mine.map((d) => hourDec(d.login_at));
    const logouts = mine.filter((d) => d.logout_at).map((d) => hourDec(d.logout_at));
    const early = mine.map((d) => earlyMinutes(p, { ...d, work_date: d.d }));
    return {
      name: o.name, workingDays: due, present, absent: Math.max(0, due - mine.filter((d) => working.includes(d.d)).length),
      late: mine.filter((d) => d.late_minutes > 0).length, lateMin: sumOf(mine, 'late_minutes'),
      avgLogin: logins.length ? decLabel(logins.reduce((a, h) => a + h, 0) / logins.length) : '—',
      avgLogout: logouts.length ? decLabel(logouts.reduce((a, h) => a + h, 0) / logouts.length) : '—',
      leftEarly: mine.filter((d) => d.left_early).length, earlyMin: early.reduce((a, m) => a + m, 0),
      noLogout: mine.filter((d) => /^No logout/.test(d.end_note || '')).length,
      ...(() => { // logged out in the middle of a day and came back
        const g = mine.map((d) => betweenLogouts(sessions[`${o.id}|${d.d}`] || []));
        return { outs: g.reduce((a, x) => a + x.count, 0), outDays: g.filter((x) => x.count).length, outSec: g.reduce((a, x) => a + x.sec, 0) };
      })(),
      work: sumOf(mine, 'work'), brk: sumOf(mine, 'brk'), idle: sumOf(mine, 'idle'),
      _tone: due && present / due < 0.8 ? 'red' : '',
    };
  });
  const T = { name: 'Total' };
  for (const k of ['workingDays', 'present', 'absent', 'late', 'lateMin', 'leftEarly', 'earlyMin', 'noLogout', 'outs', 'outDays', 'outSec', 'work', 'brk', 'idle']) T[k] = sumOf(rows, k);
  T.avgLogin = ''; T.avgLogout = '';
  return {
    columns: [
      { key: 'name', label: 'Operator' }, { key: 'workingDays', label: 'Working days', type: 'int' }, { key: 'present', label: 'Present', type: 'int' },
      { key: 'absent', label: 'Absent', type: 'int', warn: true }, { key: 'late', label: 'Late days', type: 'int', warn: true }, { key: 'lateMin', label: 'Late minutes', type: 'int' },
      { key: 'avgLogin', label: 'Average login', type: 'time' }, { key: 'avgLogout', label: 'Average logout', type: 'time' },
      { key: 'leftEarly', label: 'Left early (days)', type: 'int', warn: true }, { key: 'earlyMin', label: 'Left early (minutes)', type: 'int', warn: true },
      { key: 'noLogout', label: 'No logout', type: 'int', warn: true },
      { key: 'outs', label: 'Logged out during the day (times)', type: 'int', warn: true },
      { key: 'outDays', label: 'Days with a logout during the day', type: 'int', warn: true },
      { key: 'outSec', label: 'Time logged out during the day', type: 'hours', warn: true },
      { key: 'work', label: 'Working hours', type: 'hours' }, { key: 'brk', label: 'Break', type: 'hours' },
      { key: 'idle', label: IDLE_LABEL, type: 'hours', warn: true },
    ],
    rows, total: T,
  };
}

const IDLE_LABEL = `Idle (no keyboard / mouse for ${IDLE_AFTER_MIN}+ min)`;

/**
 * Logouts in the middle of a day (logged out, then logged in again later the same day): how many, the time between
 * each logout and the next login, and the time of the first one. The last logout of the day is not counted here
 * (it is "Last logout" / "Left early").
 */
function betweenLogouts(list) {
  let count = 0; let sec = 0; let first = '';
  for (let i = 0; i < list.length - 1; i += 1) {
    const out = list[i].out;
    if (!out) continue; // no logout recorded before the next login
    count += 1;
    if (!first) first = timeLabel(out);
    sec += Math.max(0, (new Date(list[i + 1].in) - new Date(out)) / 1000);
  }
  return { count, sec: Math.round(sec), first };
}

/** One line per operator per day: each login and logout, late and early minutes, working time. */
async function logins(P) {
  const p = await getProject();
  const [ops, days] = await Promise.all([operators(P), workDays(P.from, P.to, P.op)]);
  const names = Object.fromEntries(ops.map((o) => [o.id, o.name]));
  const sessions = await sessionsOf(ops.map((o) => o.id), P.from, P.to);
  const today = localDate();
  const rows = days
    .sort((a, b) => (a.d === b.d ? String(names[a.id] || '').localeCompare(names[b.id] || '') : a.d < b.d ? 1 : -1))
    .map((d) => {
      const list = sessions[`${d.id}|${d.d}`] || [];
      const pairs = list.map((x, i) => {
        const out = x.out || (i === list.length - 1 && d.logout_at ? new Date(d.logout_at) : null);
        const how = x.how === 'idle_logout' ? ' (auto)' : '';
        return `${timeLabel(x.in)} – ${out ? `${timeLabel(out)}${how}` : d.d === today && i === list.length - 1 ? 'still in' : '?'}`;
      });
      const gaps = betweenLogouts(list);
      const early = earlyMinutes(p, { ...d, work_date: d.d });
      const st = shiftTimes(p, d.d);
      const how = !d.logout_at ? (d.d === today ? 'Still logged in' : '—')
        : /^No logout/.test(d.end_note || '') ? 'No logout (closed at last activity)'
          : /^Logged out automatically/.test(d.end_note || '') ? 'Auto logout (screen not used)' : 'Logged out';
      return {
        date: shortDay(`${d.d}T12:00:00Z`), name: names[d.id] || d.id,
        login: timeLabel(d.login_at), logout: d.logout_at ? timeLabel(d.logout_at) : d.d === today ? 'still in' : '—',
        sessions: pairs.join(', '), how, logins: list.length || 1,
        outs: gaps.count || null, outSec: gaps.sec || null, firstOut: gaps.first || '',
        lateMin: n(d.late_minutes) || null, earlyMin: early || null,
        shiftEnd: st ? timeLabel(st.end) : 'day off', work: n(d.work), brk: n(d.brk), idle: n(d.idle) || null,
        _tone: early || gaps.count ? 'amber' : '',
      };
    });
  const T = { date: 'Total', name: `${rows.length} day${rows.length === 1 ? '' : 's'}`, login: '', logout: '', sessions: '', how: '', shiftEnd: '', firstOut: '',
    logins: sumOf(rows, 'logins'), outs: sumOf(rows, 'outs'), outSec: sumOf(rows, 'outSec'), lateMin: sumOf(rows, 'lateMin'), earlyMin: sumOf(rows, 'earlyMin'), work: sumOf(rows, 'work'), brk: sumOf(rows, 'brk'), idle: sumOf(rows, 'idle') };
  return {
    columns: [
      { key: 'date', label: 'Date' }, { key: 'name', label: 'Operator' }, { key: 'login', label: 'First login', type: 'time' },
      { key: 'logout', label: 'Last logout', type: 'time' }, { key: 'shiftEnd', label: 'Shift end', type: 'time' },
      { key: 'earlyMin', label: 'Left early (minutes)', type: 'int', warn: true }, { key: 'lateMin', label: 'Late (minutes)', type: 'int', warn: true },
      { key: 'outs', label: 'Logged out during the day (times)', type: 'int', warn: true },
      { key: 'firstOut', label: 'First logout' },
      { key: 'outSec', label: 'Time logged out during the day', type: 'hours', warn: true },
      { key: 'sessions', label: 'All logins and logouts' }, { key: 'logins', label: 'Logins', type: 'int' },
      { key: 'how', label: 'How the day ended' },
      { key: 'work', label: 'Working hours', type: 'hours' }, { key: 'brk', label: 'Break', type: 'hours' },
      { key: 'idle', label: IDLE_LABEL, type: 'hours', warn: true },
    ],
    rows, total: T,
  };
}

const FLAG_COLS = ['isbn', 'spelling', 'ddc', 'empty', 'duplicate', 'format'];
// Mistakes caught before saving (the form refused the save) and after (the reviewer corrected the record)
const MISTAKE_LABEL = { refEmpty: 'Save refused: mandatory field empty', refFormat: 'Save refused: wrong format', refIsbn: 'Save refused: wrong ISBN', corrected: 'Corrected by the reviewer', other: 'Other flag' };
async function quality(P) {
  const [ops, books, flags, sent, refused, corrected, spot] = await Promise.all([
    operators(P), booksBy(P.from, P.to, 'operator_id'),
    q(`SELECT b.operator_id g, f.flag_type t, COUNT(*) c FROM book_flags f JOIN books b ON b.id = f.book_id
       WHERE ${sqlLocalDate('f.created_at')} BETWEEN ? AND ? AND f.flag_type NOT IN ('spot') GROUP BY g, t`, [P.from, P.to]),
    q(`SELECT operator_code g, COUNT(*) c, SUM(status = 'waiting') waiting FROM send_backs WHERE ${sqlLocalDate('sent_at')} BETWEEN ? AND ? GROUP BY g`, [P.from, P.to]),
    q(`SELECT user_code g, new_value v FROM audit_log WHERE action = 'record.save_refused' AND ${sqlLocalDate('created_at')} BETWEEN ? AND ?`, [P.from, P.to]),
    q(`SELECT b.operator_id g, COUNT(DISTINCT r.book_id) c FROM reviews r JOIN books b ON b.id = r.book_id
       WHERE r.decision IN ('accept_suggestion','edit') AND ${sqlLocalDate('r.decided_at')} BETWEEN ? AND ? GROUP BY g`, [P.from, P.to]),
    q(`SELECT b.operator_id g, COUNT(*) c, SUM(r.decision = 'send_back') bad FROM reviews r JOIN books b ON b.id = r.book_id
       WHERE r.is_spot_check = 1 AND ${sqlLocalDate('r.decided_at')} BETWEEN ? AND ? GROUP BY g`, [P.from, P.to]),
  ]);
  const b = keyBy(books); const s = keyBy(sent); const cor = keyBy(corrected); const sp = keyBy(spot);
  const fl = {};
  for (const f of flags) {
    const k = FLAG_COLS.includes(f.t) ? f.t : 'other';
    const m = (fl[f.g] ||= {});
    m[k] = (m[k] || 0) + n(f.c);
  }
  // Refused saves: each field marked red once per refused save, by kind
  for (const r of refused) {
    let v = r.v; try { if (typeof v === 'string') v = JSON.parse(v); } catch { v = {}; }
    const m = (fl[r.g] ||= {});
    for (const kind of Object.values(v || {})) {
      const k = kind === 'empty' ? 'refEmpty' : kind === 'isbn' ? 'refIsbn' : 'refFormat';
      m[k] = (m[k] || 0) + 1;
    }
  }
  for (const c of corrected) (fl[c.g] ||= {}).corrected = n(c.c);
  const ALL = [...FLAG_COLS, 'other', 'refEmpty', 'refFormat', 'refIsbn', 'corrected'];
  const rows = listed(ops, b, fl, s, sp).map((o) => {
    const x = b[o.id] || {}; const f = fl[o.id] || {};
    const top = Object.entries(f).filter(([, v]) => v > 0).sort((a2, b2) => b2[1] - a2[1])[0];
    return {
      name: o.name, entered: n(x.entered), rft: pct(n(x.clean), n(x.entered)),
      ...Object.fromEntries(ALL.map((k) => [k, f[k] || 0])),
      sentBack: n(s[o.id]?.c), waiting: n(s[o.id]?.waiting),
      spot: n(sp[o.id]?.c), spotBad: n(sp[o.id]?.bad),
      most: top ? FLAG_LABEL[top[0]] || MISTAKE_LABEL[top[0]] || top[0] : '—',
    };
  });
  const T = { name: 'Total', most: '' };
  for (const k of ['entered', ...ALL, 'sentBack', 'waiting', 'spot', 'spotBad']) T[k] = sumOf(rows, k);
  T.rft = pct(sumOf(books, 'clean'), T.entered);
  return {
    columns: [
      { key: 'name', label: 'Operator name' }, { key: 'entered', label: 'Books entered', type: 'int' }, { key: 'rft', label: 'Error-free %', type: 'pct', good: 95 },
      { key: 'refEmpty', label: MISTAKE_LABEL.refEmpty, type: 'int', warn: true }, { key: 'refFormat', label: MISTAKE_LABEL.refFormat, type: 'int', warn: true },
      { key: 'refIsbn', label: MISTAKE_LABEL.refIsbn, type: 'int', warn: true },
      ...FLAG_COLS.map((k) => ({ key: k, label: `Flagged: ${FLAG_LABEL[k] || k}`, type: 'int', warn: true })),
      { key: 'other', label: MISTAKE_LABEL.other, type: 'int' }, { key: 'corrected', label: MISTAKE_LABEL.corrected, type: 'int', warn: true },
      { key: 'spot', label: 'Spot checked', type: 'int' }, { key: 'spotBad', label: 'Spot check sent back', type: 'int', warn: true },
      { key: 'sentBack', label: 'Sent back', type: 'int', warn: true }, { key: 'waiting', label: 'Not fixed yet', type: 'int', warn: true },
      { key: 'most', label: 'Most common mistake' },
    ],
    rows, total: T,
  };
}

async function payment(P) {
  const [d, paidIn] = await Promise.all([
    payDue(P.to),
    q(`SELECT operator_code g, SUM(amount) a FROM pay_payments WHERE project_id = 1 AND cancelled_at IS NULL AND ${sqlLocalDate('approved_at')} BETWEEN ? AND ? GROUP BY g`, [P.from, P.to]),
  ]);
  const pin = keyBy(paidIn);
  const rows = d.groups.flatMap((g) => g.rows.filter((r) => !P.op || r.id === P.op).map((r) => ({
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
  };
}

const BUILD = { work, daily, attendance, logins, quality, payment, contractor };

/** One report for a period: { key, title, question, period, columns, rows, total } */
export async function report(kind, from, to, op) {
  const def = REPORTS.find((r) => r.key === kind);
  if (!def) throw bad('Unknown report.', 404);
  const P = period(from, to);
  const p = await getProject();
  // One person only (reports with a row per person): op = the operator's login ID
  let people;
  if (def.perPerson) {
    people = (await operators()).map((o) => ({ id: o.id, name: o.name, disabled: o.status === 'disabled' }));
    if (op) {
      const who = people.find((o) => o.id === String(op));
      if (!who) throw bad('That operator was not found.', 404);
      P.op = who.id;
      P.label = `${P.label} · ${who.name}`;
    }
  }
  return { ...def, project: p.name, from: P.from, to: P.to, op: P.op || '', people, periodLabel: P.label, generated: `${shortDay(new Date())}`, ...(await BUILD[kind](P)) };
}

/* ===================================================================== CSV */
const cell = csvCell; // safe CSV cells (formula injection): see security.js
const plain = (c, v) => {
  if (v === null || v === undefined) return '';
  if (c.type === 'hours') return (Math.round((n(v) / 3600) * 100) / 100).toFixed(2);
  if (c.type === 'money') return n(v).toFixed(2);
  return v;
};
/** A report with a serial number column (S.No) first, for the downloaded files. */
export function withSno(r) {
  if (r.columns[0]?.key === '_sno') return r;
  return {
    ...r,
    columns: [{ key: '_sno', label: 'S.No', type: 'int' }, ...r.columns],
    rows: r.rows.map((row, i) => ({ _sno: i + 1, ...row })),
    total: { _sno: null, ...r.total },
  };
}

/** A report for download: refused when it has no rows (there is nothing to download). */
export async function reportForFile(kind, from, to, op) {
  const r = await report(kind, from, to, op);
  if (!r.rows.length) throw bad('Nothing to download: this report has no rows for the period chosen.', 409);
  return r;
}

export async function reportCsv(kind, from, to, res, op) {
  const r = await reportForFile(kind, from, to, op);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${r.key}-report-${r.from}-to-${r.to}.csv"`);
  res.send(csvText(r));
}

/** A report (from report()) as CSV text for Excel, with a BOM. Also used for email attachments. */
export function csvText(r0) {
  const r = withSno(r0);
  const head = r.columns.map((c) => (c.type === 'hours' ? `${c.label} (h)` : c.type === 'money' ? `${c.label} (Rs)` : c.type === 'pct' ? `${c.label} (%)` : c.label));
  const lines = [
    cell(`${r.title} · ${r.project} · ${r.periodLabel}`),
    head.map(cell).join(','),
    ...r.rows.map((row) => r.columns.map((c) => cell(plain(c, row[c.key]))).join(',')),
    r.columns.map((c) => cell(plain(c, r.total[c.key]))).join(','),
  ];
  return `﻿${lines.join('\r\n')}\r\n`;
}
