// Admin side. Every number on these screens is calculated from MySQL; nothing is stored twice.
import { db, rowToRecord, COLUMNS, isCustomKey, customColumnOf, setTagWriting } from './db.js';
import { getConfig } from './formConfig.js';
import { derivedNumbers } from '../shared/classification.js';
import { getProject, projectCounts, segmentsOf, totals, projectDays, overtimeOf, isWorkDay, breakList, earlyMinutes, sessionsOf, idleNow, IDLE_AFTER_MIN } from './shift.js';
import { localDate, timeLabel, hourDec, decLabel, dur, dayMonth, shortDay, addDays, daysBetween, timeToDec, sqlLocalDate, sqlLocalHour, TZ_OFFSET, nowLabel, weekdayOf } from './time.js';
import { FLAG_LABEL, FLAG_TABS } from './workflow.js';
import { loadRefData } from './refdata.js';
import { readerOf } from './readers.js';
import { hashPassword, passwordProblem, revokeUserSessions, forgetUser } from './auth.js';
import { csvCell, contentMatches, decodeBase64 } from './security.js';
import { REPORTS, report, reportCsv } from './reports.js';
import { BASIS_COLS, BASIS_JOIN, basisOf, readBasis, listContractors, saveContractor, payDue, payDueCsv, approvePayments, cancelPayment, getRates, saveRates, ensureRates, PAY_TYPES, ENGAGEMENTS, WORK_ROLES } from './pay.js';
import { reportXlsx, reportPdf } from './reportFiles.js';
import { readAppLog, appLogRows } from './appLog.js';
import { streamImagesZip, IMAGE_EXPORT_MAX } from './imageExport.js';
import { emailOverview, saveEmailSettings, sendTestEmail, saveSchedule, setScheduleOn, deleteSchedule, sendScheduleNow } from './emailReports.js';

/** Review can write a suggestion into this field (a column in books, or a custom field). */
const canApplyTo = (key) => !!(key && (COLUMNS[key] || isCustomKey(key)));

const q = async (sql, params = []) => (await db().query(sql, params))[0];
const one = async (sql, params = []) => (await q(sql, params))[0] || null;
const n = (v) => Number(v || 0);
const pct1 = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : 0);
const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));
const rupees = (v) => `₹${Math.round(v).toLocaleString('en-IN')}`;
const ACCEPTED = "('accepted','exported','loaded')";
const audit = (user, action, entity, id, oldV, newV) => db().query('INSERT INTO audit_log SET ?', [{
  user_code: user?.id || null, action, entity, entity_id: id == null ? null : String(id), old_value: oldV === undefined ? null : JSON.stringify(oldV), new_value: newV === undefined ? null : JSON.stringify(newV),
}]);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** Operators who work on the project (active logins). */
const activeOperators = () => q(
  `SELECT u.code id, u.full_name name, u.initials, c.code pc, ${BASIS_COLS} FROM users u
   JOIN operators o ON o.user_code = u.code LEFT JOIN computers c ON c.id = o.computer_id ${BASIS_JOIN}
   WHERE u.role = 'operator' AND u.status = 'active' ORDER BY u.full_name`);

/* ===================================================================== Project / layout */
export async function projectSummary() {
  const p = await getProject();
  const c = await projectCounts();
  return { name: p.name, day: p.day, totalDays: p.totalDays, totalBooks: p.totalBooks, entered: c.entered, waitingReview: c.in_review, now: nowLabel() };
}

/* ===================================================================== Overview (A1) */
async function overview() {
  const p = await getProject();
  const c = await projectCounts();
  const today = p.today;
  const [perDay, last7, flags7] = await Promise.all([
    q(`SELECT ${sqlLocalDate('created_at')} d, COUNT(*) n FROM books GROUP BY d ORDER BY d`),
    one(`SELECT COUNT(*) n FROM books WHERE ${sqlLocalDate('created_at')} > ?`, [addDays(today, -7)]),
    q(`SELECT flag_type t, COUNT(*) n FROM book_flags WHERE ${sqlLocalDate('created_at')} > ? AND flag_type NOT IN ('spot','other') GROUP BY flag_type ORDER BY n DESC`, [addDays(today, -7)]),
  ]);
  const remainingDays = Math.max(1, p.totalDays - p.day + 1);
  const remaining = Math.max(0, p.totalBooks - c.entered);
  const avg7 = Math.round(n(last7.n) / 7);
  let cum = 0;
  const progress = perDay.map((r) => { cum += n(r.n); return { day: daysBetween(p.startDate, r.d) + 1, cum }; }).filter((x) => x.day >= 1);
  return {
    project: {
      day: p.day, totalDays: p.totalDays, totalBooks: p.totalBooks, entered: c.entered, accepted: c.accepted,
      enteredToday: c.entered_today, flaggedToday: c.flagged_today, waitingReview: c.in_review, sentBackToOperators: c.sent_back,
      dailyNeed: Math.ceil(remaining / remainingDays), avg7,
      forecastDay: avg7 ? p.day + Math.ceil(remaining / avg7) : null,
      planEnd: p.startDate && p.totalDays ? dayMonth(`${addDays(p.startDate, p.totalDays - 1)}T12:00:00Z`) : '',
    },
    progress,
    team: await teamToday(p),
    pipeline: await pipeline(),
    checksFlagged: flags7.map((f) => ({ label: FLAG_LABEL[f.t] || f.t, value: n(f.n) })),
    payments: await paymentsSummary(today),
  };
}

/** Overview card: payments approved (approved = paid), this month, and what is still due. */
async function paymentsSummary(today) {
  const r = await one(`SELECT COUNT(*) c, COALESCE(SUM(amount), 0) total, MAX(approved_at) last,
      COALESCE(SUM(CASE WHEN ${sqlLocalDate('approved_at')} >= ? THEN amount END), 0) month
    FROM pay_payments WHERE project_id = 1 AND cancelled_at IS NULL`, [`${today.slice(0, 8)}01`]);
  let due = null; let peopleDue = 0;
  try { const d = await payDue(); due = d.stats.due; peopleDue = d.stats.peopleDue; } catch { /* the card still shows what was approved */ }
  return {
    approved: rupees(n(r.total)), count: n(r.c), month: rupees(n(r.month)),
    last: r.last ? dayMonth(r.last) : null, due, peopleDue,
  };
}

async function pipeline() {
  const r = await one(`SELECT COUNT(*) entered, SUM(status = 'in_review') review, SUM(status = 'sent_back') back, SUM(status IN ${ACCEPTED}) accepted FROM books`);
  return [
    { label: 'Saved by operators', value: n(r.entered) },
    { label: 'Waiting for review', value: n(r.review) },
    { label: 'Sent back to operators', value: n(r.back) },
    { label: 'Accepted', value: n(r.accepted) },
  ];
}

/** What each operator is doing now, from attendance, segments and the last save. */
async function floorState(p, date = p.today) {
  const ops = await activeOperators();
  const atts = await q('SELECT * FROM attendance_days WHERE work_date = ?', [date]);
  const segs = await segmentsOf(atts.map((a) => a.id));
  const books = await q(`SELECT operator_id, COUNT(*) n, SUM(flag_count > 0) flagged, MAX(created_at) last FROM books WHERE ${sqlLocalDate('created_at')} = ? GROUP BY operator_id`, [date]);
  const lastTitles = await q(`SELECT b.operator_id, b.title FROM books b JOIN (SELECT operator_id, MAX(id) id FROM books WHERE ${sqlLocalDate('created_at')} = ? GROUP BY operator_id) m ON m.id = b.id`, [date]);
  const byOp = Object.fromEntries(books.map((b) => [b.operator_id, b]));
  const titleOf = Object.fromEntries(lastTitles.map((t) => [t.operator_id, t.title]));
  const idleMin = 10; // "no record saved" alert after three times this, while working
  return ops.map((o) => {
    const a = atts.find((x) => x.operator_code === o.id);
    const s = a ? segs[a.id] || [] : [];
    const t = totals(s);
    const open = s.find((x) => !x.ended_at);
    const b = byOp[o.id];
    const records = n(b?.n); const flagged = n(b?.flagged);
    const lastAt = b?.last ? new Date(b.last) : null;
    const sinceSave = lastAt ? Math.round((Date.now() - lastAt) / 60000) : null;
    let now; let alert = null;
    let alertKind = null; let alertText = null; // for the bell: what kind, and the message without the name
    if (!a) now = { label: 'Not logged in', tone: 'gray', dot: 'gray', state: 'Not logged in today', out: true };
    else if (a.logout_at) now = { label: `Out ${timeLabel(a.logout_at)}`, tone: 'gray', dot: 'gray', state: `Logged out at ${timeLabel(a.logout_at)}`, out: true };
    // Same states as the Attendance page and the operator's own screen
    else if (open?.kind === 'away') now = { label: 'Shift not started', tone: 'gray', dot: 'gray', state: `Logged in at ${timeLabel(a.login_at)}, before the shift start` };
    else if (open?.kind === 'break') {
      // A break taken by the operator (lunch too) is held to the break allowance
      const m = Math.round((Date.now() - new Date(open.started_at)) / 60000);
      const allowed = p.targets.breakMin;
      now = { label: `Break ${m}m`, tone: 'amber', dot: 'amber', state: `Break started ${timeLabel(open.started_at)}` };
      if (allowed && m > allowed) {
        alert = `${o.name} has been on break for ${m} minutes, over the ${allowed} minute allowance.`;
        alertKind = 'long_break'; alertText = `On break since ${timeLabel(open.started_at)} (${m} min). Allowance is ${allowed} min.`;
      }
    } else {
      const startedAt = open ? new Date(open.started_at) : null;
      const quietSince = lastAt && startedAt ? (lastAt > startedAt ? lastAt : startedAt) : (lastAt || startedAt);
      const quiet = quietSince ? Math.round((Date.now() - quietSince) / 60000) : 0;
      now = { label: 'Entering', tone: 'green', dot: 'green', state: quiet >= idleMin ? `Working, no record saved since ${timeLabel(quietSince)}` : 'Entering' };
      if (quiet >= idleMin * 3) {
        alert = `${o.name} is at the keyboard but has not saved a record for ${quiet} minutes.`;
        alertKind = 'no_save'; alertText = `Working, but no record saved since ${timeLabel(quietSince)} (${quiet} min).`;
      }
    }
    return {
      ...o, att: a, segs: s, totals: t, records, flagged, now, alert, alertKind, alertText, sinceSave, lastAt, lastTitle: titleOf[o.id] || '',
      rft: records ? pct1(records - flagged, records) : null,
      perHour: t.entering > 600 ? Math.round((records / (t.entering / 3600)) * 10) / 10 : null,
    };
  });
}

async function teamToday(p) {
  const st = await floorState(p);
  return st.map((o) => ({
    name: o.name, now: { label: o.now.label, tone: o.now.tone },
    login: o.att?.login_at ? timeLabel(o.att.login_at) : '—', late: !!o.att?.late_minutes,
    time: dur(o.totals.entering), records: o.records, perHour: o.perHour ?? '—', rft: o.rft, flagged: o.flagged,
    reader: readerOf(o.id),
  }));
}

/* ===================================================================== Live floor (A2) */
async function liveFloor() {
  const p = await getProject();
  const st = await floorState(p);
  const nowH = Math.floor(hourDec());
  const hours = Array.from({ length: 6 }, (_, i) => nowH - 5 + i);
  const perHour = await q(`SELECT operator_id, ${sqlLocalHour('created_at')} h, COUNT(*) n FROM books WHERE ${sqlLocalDate('created_at')} = ? GROUP BY operator_id, h`, [p.today]);
  const feed = await q(`SELECT b.created_at, b.title, b.result_label, b.result_tone, u.full_name FROM books b JOIN users u ON u.code = b.operator_id
                        WHERE ${sqlLocalDate('b.created_at')} = ? ORDER BY b.created_at DESC, b.id DESC LIMIT 15`, [p.today]);
  const lastHour = one(`SELECT COUNT(*) n FROM books WHERE created_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR`);
  return {
    alerts: st.filter((o) => o.alert).map((o) => o.alert).join(' ') || 'No alerts right now.',
    summary: {
      loggedIn: st.filter((o) => o.att && !o.att.logout_at).length, total: st.length,
      typing: st.filter((o) => o.now.label === 'Entering').length, lastHour: n((await lastHour).n),
      readersOnline: st.filter((o) => readerOf(o.id).state === 'online').length,
      readersOffline: st.filter((o) => o.att && !o.att.logout_at && ['offline', 'no-agent'].includes(readerOf(o.id).state)).length,
    },
    cards: st.map((o) => ({
      name: o.name, id: o.id, initials: o.initials, red: o.rft !== null && o.rft < 90,
      badge: { label: o.now.label, tone: o.now.tone }, dot: o.now.dot, state: o.now.state,
      task: o.lastTitle ? `Last saved: ${o.lastTitle}` : 'Nothing saved yet today', count: o.records,
      saved: o.sinceSave === null ? 'no saves yet' : o.sinceSave < 60 ? `saved ${o.sinceSave} min ago` : `saved ${dur(o.sinceSave * 60)} ago`,
      bars: hours.map((h) => n(perHour.find((x) => x.operator_id === o.id && Number(x.h) === h)?.n)),
      alert: !!o.alert, out: !!o.now.out, reader: readerOf(o.id),
    })),
    feed: feed.map((f) => ({ t: timeLabel(f.created_at).replace(/\s?[ap]m$/, ''), who: f.full_name, title: f.title || '(untitled)', result: f.result_tone === 'green' ? 'Clean' : (f.result_label || '').replace(/ flagged$/, ''), tone: f.result_tone || 'gray' })),
  };
}

/* ===================================================================== Hourly output */
async function hourlyDay(p, date, live) {
  const sh = p.shift;
  const first = sh ? Math.floor(sh.startDec) : 9;
  const last = sh ? Math.ceil(sh.endDec) - 1 : 17;
  const hours = []; for (let h = first; h <= last; h++) hours.push(h);
  const target = p.targets.hourly;
  const half = Math.round(target / 2);
  const expected = hours.map((h) => (sh && h === last && sh.endDec % 1 ? half : target));
  const rows = await q(`SELECT b.operator_id id, u.full_name name, ${sqlLocalHour('b.created_at')} h, COUNT(*) n FROM books b JOIN users u ON u.code = b.operator_id
                        WHERE ${sqlLocalDate('b.created_at')} = ? GROUP BY b.operator_id, u.full_name, h`, [date]);
  const present = await q('SELECT a.operator_code id, u.full_name name FROM attendance_days a JOIN users u ON u.code = a.operator_code WHERE a.work_date = ?', [date]);
  const names = new Map([...present, ...rows].map((r) => [r.id, r.name]));
  const nowH = hourDec();
  const runningIndex = live ? hours.findIndex((h) => h === Math.floor(nowH)) : -1;
  const doneCount = live ? (runningIndex >= 0 ? runningIndex + 1 : hours.filter((h) => h < nowH).length) : hours.length;
  const lbl = (h) => `${((h + 11) % 12) + 1} ${h >= 12 ? 'pm' : 'am'}`;
  return {
    title: `${live ? 'Today' : date === addDays(p.today, -1) ? 'Yesterday' : 'Day'} · ${shortDay(`${date}T12:00:00Z`)}`,
    date, live: live && runningIndex >= 0,
    hours: hours.map(lbl), expected,
    runningIndex: runningIndex >= 0 ? runningIndex : undefined,
    runningExpected: runningIndex >= 0 ? Math.round(expected[runningIndex] * (nowH % 1)) : undefined,
    runningLabel: runningIndex >= 0 ? `now ${timeLabel(new Date())}` : undefined,
    rows: [...names.entries()].sort((a, b) => a[1].localeCompare(b[1])).map(([id, name]) => ({
      name, values: hours.slice(0, doneCount).map((h) => n(rows.find((r) => r.id === id && Number(r.h) === h)?.n)),
    })),
  };
}
async function hourly(date) {
  const p = await getProject();
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw bad('Pick a valid date.');
  if (date && date > p.today) throw bad('That day has not come yet. Pick today or an earlier day.');
  const d = date || p.today;
  const prev = addDays(d, -1);
  return {
    legendNote: `Number in each box = books entered in that hour. Target: ${p.targets.hourly} an hour, ${Math.round(p.targets.hourly / 2)} in a last half hour. Daily target ${p.targets.daily}.`,
    dailyTarget: p.targets.daily,
    days: [await hourlyDay(p, d, d === p.today), await hourlyDay(p, prev, false)],
  };
}

/* ===================================================================== Attendance (A4) */
// Kinds of time on the day timeline. Working hours = "entering" only.
const KIND = {
  entering: { code: 'e', label: 'Working' },
  break: { code: 'b', label: 'Break' },
  // From before lunch time and auto break were removed: shown as break
  lunch: { code: 'b', label: 'Break' },
  idle: { code: 'b', label: 'Break' },
  away: { code: 'n', label: 'Before the shift start (not counted)' },
};
// Under a minute is still shown (a short break is not "nothing"): "< 1 min"; no time at all is "—"
const durOr = (sec) => (sec >= 60 ? dur(sec) : sec >= 1 ? '< 1 min' : '—');
/** 250 -> "4 h 10 m", 35 -> "35 min" */
const minText = (m) => (m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} m` : `${m} min`);
const segSec = (x) => Math.max(0, ((x.ended_at ? new Date(x.ended_at) : new Date()) - new Date(x.started_at)) / 1000);

async function attendance(date) {
  const p = await getProject();
  const d = date && /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= p.today ? date : p.today;
  const live = d === p.today;
  const sh = p.shift;
  const workDay = isWorkDay(p, d);
  const ops = await activeOperators();
  const atts = await q('SELECT * FROM attendance_days WHERE work_date = ?', [d]);
  const [segs, sessions] = await Promise.all([segmentsOf(atts.map((a) => a.id)), sessionsOf(ops.map((o) => o.id), d, d)]);
  const nowDec = hourDec();

  const people = ops.map((o) => {
    const a = atts.find((x) => x.operator_code === o.id && x.login_at);
    const s = a ? segs[a.id] || [] : [];
    const t = totals(s);
    const open = s.find((x) => !x.ended_at);
    let status;
    if (!a) status = live ? { key: 'none', label: 'Not logged in', tone: 'gray' } : workDay ? { key: 'absent', label: 'Absent', tone: 'red' } : { key: 'off', label: 'Day off', tone: 'gray' };
    else if (a.logout_at) status = { key: 'out', label: 'Logged out', tone: 'gray' };
    else if (!live) status = { key: 'out', label: 'No logout', tone: 'amber' };
    else if (open?.kind === 'away') status = { key: 'early', label: 'Shift not started', tone: 'gray' };
    else if (open?.kind === 'break') status = { key: 'break', label: 'On break', tone: 'amber' };
    else status = { key: 'work', label: 'Working', tone: 'green' };
    // Time in office from the shift start (time logged in before the start is not counted)
    const inOffice = a ? t.entering + t.break : 0;
    const ot = a ? overtimeOf(s, p, d) : 0; // after the shift end, or all of a day off
    const idle = a ? Math.round(idleNow(a, open)) : 0; // working time with the screen not used (part of the working time)
    return {
      id: o.id, name: o.name, basis: basisOf(o).label, status,
      login: a ? timeLabel(a.login_at) : '—', loginLate: !!a?.late_minutes, lateMin: a?.late_minutes || 0,
      logout: !a ? '—' : a.logout_at ? timeLabel(a.logout_at) : live ? 'still in' : '—', logoutEarly: !!a?.left_early,
      earlyMin: earlyMinutes(p, a), earlyText: earlyMinutes(p, a) ? `left ${minText(earlyMinutes(p, a))} early` : '',
      // Every login and logout of the day (a person can log out and in again)
      sessions: (sessions[`${o.id}|${d}`] || []).map((x, i, all) => {
        const out = x.out || (i === all.length - 1 && a?.logout_at ? new Date(a.logout_at) : null);
        const how = x.how || (out ? (/^No logout/.test(a?.end_note || '') ? 'auto' : 'logout') : null);
        return { in: timeLabel(x.in), out: out ? timeLabel(out) : x.how === 'missing' ? '?' : live ? 'still in' : '—', how: { logout: 'Logged out', idle_logout: 'Auto logout (screen not used)', auto: 'No logout: closed at last activity', missing: 'No logout recorded (browser closed?), logged in again' }[how] || '' };
      }),
      autoClosed: /^No logout/.test(a?.end_note || ''), note: a?.end_note || '',
      workSec: Math.round(t.entering), breakSec: Math.round(t.break),
      overtimeSec: Math.round(ot), overtime: durOr(ot),
      work: durOr(t.entering), breaks: durOr(t.break), inOffice: durOr(inOffice),
      idleSec: idle, idle: durOr(idle), idleAfterMin: IDLE_AFTER_MIN,
      segs: s.map((x) => [hourDec(x.started_at), x.ended_at ? hourDec(x.ended_at) : nowDec, KIND[x.kind]?.code || 'e']),
      // Each break with its times
      breakTimes: breakList(s), breakCount: breakList(s).filter((b) => b.kind === 'break').length,
      blocks: s.filter((x) => segSec(x) >= 30).map((x) => ({
        kind: KIND[x.kind]?.code || 'e', label: KIND[x.kind]?.label || x.kind,
        from: timeLabel(x.started_at), to: x.ended_at ? timeLabel(x.ended_at) : 'now', len: dur(segSec(x)),
      })),
    };
  });

  const inToday = people.filter((r) => !['none', 'absent', 'off'].includes(r.status.key));
  const missing = people.filter((r) => ['none', 'absent'].includes(r.status.key));
  const late = people.filter((r) => r.loginLate);
  const sum = (k) => people.reduce((acc, r) => acc + r[k], 0);
  const workTotal = sum('workSec');

  // Day by day: working hours per person (this day from its segments, so it is up to the minute)
  const days = projectDays(p, d).slice(-31);
  const all = days.length ? await q(
    // Working time from the segments, as on the day view, in the reports and in pay (not the stored total)
    `SELECT a.operator_code id, a.work_date d, a.late_minutes,
            COALESCE(SUM(CASE WHEN s.kind = 'entering' THEN TIMESTAMPDIFF(SECOND, s.started_at, COALESCE(s.ended_at, UTC_TIMESTAMP())) END), 0) entering_seconds
     FROM attendance_days a LEFT JOIN activity_segments s ON s.attendance_id = a.id
     WHERE a.status = 'present' AND a.login_at IS NOT NULL AND a.work_date BETWEEN ? AND ?
     GROUP BY a.id, a.operator_code, a.work_date, a.late_minutes`,
    [days[0].date, d]) : [];
  const secOf = (id, day) => {
    if (day === d) { const r = people.find((x) => x.id === id); return r && !['none', 'absent', 'off'].includes(r.status.key) ? r.workSec : null; }
    const r = all.find((x) => x.id === id && x.d === day);
    return r ? n(r.entering_seconds) : null;
  };
  const grid = ops.map((o) => {
    const secs = days.map((x) => secOf(o.id, x.date));
    const worked = secs.filter((v) => v !== null);
    const total = worked.reduce((acc, v) => acc + v, 0);
    return {
      name: o.name,
      hours: secs.map((v) => (v === null ? null : Math.round(v / 360) / 10)),
      late: days.filter((x) => all.some((a) => a.id === o.id && a.d === x.date && a.late_minutes > 0) || (x.date === d && people.find((r) => r.id === o.id)?.loginLate)).map((x) => x.n),
      daysPresent: worked.length, total: durOr(total), avg: worked.length ? durOr(total / worked.length) : '—',
    };
  });

  return {
    date: d, live, workDay,
    dateLabel: shortDay(`${d}T12:00:00Z`),
    prev: addDays(d, -1), next: live ? null : addDays(d, 1),
    shiftLabel: sh ? `Shift ${decLabel(sh.startDec)} to ${decLabel(sh.endDec)} · late after ${decLabel(timeToDec(sh.lateAfter))}` : '',
    axis: { start: sh ? sh.startDec - 0.15 : 8.85, end: sh ? sh.endDec + 0.1 : 17.6, first: sh ? Math.floor(sh.startDec) : 9, last: sh ? Math.floor(sh.endDec) : 17 },
    nowAt: live ? nowDec : null,
    stats: {
      present: `${inToday.length} of ${people.length}`,
      presentNote: missing.length ? `${live ? 'Not in yet' : 'Absent'}: ${missing.map((r) => r.name).join(', ')}` : people.length ? 'everyone is in' : 'no operators yet',
      late: late.length,
      lateNote: late.map((r) => `${r.name} ${r.login} (${r.lateMin} min)`).join(' · ') || 'nobody late',
      work: durOr(workTotal),
      workNote: (inToday.length ? `average ${durOr(workTotal / inToday.length)} a person` : 'nobody worked') + (sum('overtimeSec') >= 60 ? ` · overtime ${dur(sum('overtimeSec'))}` : ''),
      breaks: durOr(sum('breakSec')),
      breaksNote: inToday.length ? `average ${durOr(sum('breakSec') / inToday.length)} a person` : '',
    },
    people,
    days: days.map((x) => ({ n: x.n, off: x.off, label: x.date.slice(8), date: x.date })),
    grid,
  };
}

/* ===================================================================== Review queue (A5) */
const savedLabel = (d, today) => (localDate(d) === today ? timeLabel(d) : `${dayMonth(d)}, ${timeLabel(d)}`);

async function reviewQueue(type) {
  const today = localDate();
  const counts = await q("SELECT f.flag_type t, COUNT(DISTINCT f.book_id) n FROM book_flags f WHERE f.status = 'open' GROUP BY f.flag_type");
  const all = await one("SELECT COUNT(DISTINCT book_id) n FROM book_flags WHERE status = 'open'");
  const rows = await q(
    `SELECT f.id fid, f.flag_type, f.kind, f.tone ftone, f.field_key, f.title ftitle, f.reason, f.entered_value, f.suggested_value, f.created_at fat,
            u.full_name operator_name, b.*
     FROM book_flags f JOIN books b ON b.id = f.book_id JOIN users u ON u.code = b.operator_id
     WHERE f.status = 'open' ${type && type !== 'all' ? 'AND f.flag_type = ?' : ''}
     ORDER BY f.created_at, f.id LIMIT 500`, type && type !== 'all' ? [type] : []);
  const cfg = getConfig();
  const labelOf = Object.fromEntries(cfg.fields.map((f) => [f.key, f.label]));
  const shown = cfg.fields.filter((f) => f.visible && !['quantity', 'rfid'].includes(f.key));
  const items = []; const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const rec = rowToRecord(r);
    items.push({
      key: rec.key, acc: rec.acc, title: rec.title || '(untitled)', operator: r.operator_name, coverImageId: rec.coverImageId,
      flag: FLAG_LABEL[r.flag_type] || r.flag_type, type: r.flag_type, tone: r.ftone, saved: savedLabel(r.created_at, today),
      oldDays: daysBetween(localDate(r.fat), today),
      fields: Object.fromEntries(shown.filter((f) => !f.showIf || rec.fields[f.showIf] === '1').map((f) => [f.label, f.key === 'accession' ? rec.acc : f.type === 'checkbox' ? (rec.fields[f.key] === '1' ? 'Yes' : 'No') : rec.fields[f.key] ?? ''])),
      doubt: r.field_key ? labelOf[r.field_key] || r.field_key : null,
      ruleKind: r.kind === 'ai' ? 'AI' : 'Rule', ruleTitle: r.ftitle, reason: r.reason || r.ftitle,
      entered: r.entered_value ?? '—', suggested: r.suggested_value ?? '—', canApply: !!(r.suggested_value && canApplyTo(r.field_key)),
      flagId: r.fid,
    });
  }
  return {
    tabs: FLAG_TABS.map(([key, label]) => ({ key, label, count: key === 'all' ? n(all.n) : n(counts.find((c) => c.t === key)?.n) })).filter((t) => t.key === 'all' || t.count > 0 || t.key === type),
    items, total: n(all.n),
  };
}


async function decide(user, { keys = [], action, note, type }) {
  if (!['accept', 'apply', 'sendback'].includes(action)) throw bad('Unknown action.');
  if (!Array.isArray(keys) || !keys.length) throw bad('Choose at least one record.');
  if (keys.length > 500) throw bad('Choose at most 500 records at a time.');
  if (note != null && String(note).length > 1000) throw bad('The note can have at most 1000 characters.');
  const done = []; const skipped = [];
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    for (const key of keys) {
      const id = Number(key);
      const [[b]] = await conn.query('SELECT * FROM books WHERE id = ? FOR UPDATE', [id]);
      if (!b) continue;
      const [flags] = await conn.query("SELECT * FROM book_flags WHERE book_id = ? AND status = 'open' ORDER BY id", [id]);
      if (!flags.length) { skipped.push(b.accession || id); continue; }
      const primary = (type && type !== 'all' && flags.find((f) => f.flag_type === type)) || flags.find((f) => f.suggested_value && canApplyTo(f.field_key)) || flags[0];
      const spot = flags.some((f) => f.flag_type === 'spot');
      const resolve = (status, fid) => conn.query('UPDATE book_flags SET status = ?, resolved_by = ?, resolved_at = UTC_TIMESTAMP() WHERE id = ?', [status, user.id, fid]);
      if (action === 'sendback') {
        for (const f of flags) await resolve('sent_back', f.id);
        await conn.query("UPDATE books SET status = 'sent_back', right_first_time = 0 WHERE id = ?", [id]);
        const text = String(note || '').trim() || `${primary.title}${primary.suggested_value ? ` Suggested: ${primary.suggested_value}.` : ''} Please check the book and correct it.`;
        await conn.query('INSERT INTO send_backs SET ?', [{
          book_id: id, flag_id: primary.id, operator_code: b.operator_id, sent_by: user.id, note: text.slice(0, 1000),
          original_values: JSON.stringify(Object.fromEntries(flags.filter((f) => f.field_key).map((f) => [f.field_key, f.entered_value]))),
        }]);
      } else {
        let corrected = false;
        if (action === 'apply' && primary.suggested_value && canApplyTo(primary.field_key)) {
          const col = COLUMNS[primary.field_key];
          let oldValue;
          if (col) {
            const change = { [col]: primary.suggested_value };
            // Book number and call number follow the corrected author, title, year or class number (in the record's scheme)
            if (['author', 'title', 'year', 'ddc'].includes(primary.field_key)) {
              const d = derivedNumbers({ ...rowToRecord(b).fields, [primary.field_key]: primary.suggested_value }, getConfig());
              change.book_number = d.bookNumber || null;
              change.call_number = d.callNumber || null;
            }
            await conn.query('UPDATE books SET ? WHERE id = ?', [change, id]);
            oldValue = b[col];
          } else {
            // A field the admin added: its own column and the custom_fields JSON
            oldValue = rowToRecord(b).fields[primary.field_key] ?? '';
            const own = customColumnOf(primary.field_key);
            await conn.query(
              `UPDATE books SET custom_fields = JSON_SET(COALESCE(custom_fields, JSON_OBJECT()), ?, ?)${own ? ', ?? = ?' : ''} WHERE id = ?`,
              own ? [`$."${primary.field_key}"`, primary.suggested_value, own, primary.suggested_value, id] : [`$."${primary.field_key}"`, primary.suggested_value, id],
            );
          }
          await conn.query('INSERT INTO book_edit_log SET ?', [{ book_id: id, accession: b.accession, action: 'review', changed_by: user.id, old_values: JSON.stringify({ [primary.field_key]: oldValue }), new_values: JSON.stringify({ [primary.field_key]: primary.suggested_value }) }]);
          if (primary.field_key === 'ddc') await conn.query("UPDATE ddc_decisions SET status = 'decided', choice = 'ai', final_ddc = ?, decided_by = ?, decided_at = UTC_TIMESTAMP() WHERE book_id = ? AND status = 'waiting'", [primary.suggested_value, user.id, id]);
          await resolve('fixed', primary.id);
          corrected = true;
        }
        for (const f of flags) if (!(corrected && f.id === primary.id)) await resolve('accepted', f.id);
        if (!corrected) await conn.query("UPDATE ddc_decisions SET status = 'decided', choice = 'operator', final_ddc = entered_ddc, decided_by = ?, decided_at = UTC_TIMESTAMP() WHERE book_id = ? AND status = 'waiting'", [user.id, id]);
        const wasCorrected = flags.some((f) => f.flag_type === 'other');
        await conn.query("UPDATE books SET status = 'accepted', accepted_by = ?, accepted_at = UTC_TIMESTAMP(), right_first_time = ? WHERE id = ?", [user.id, corrected || wasCorrected ? 0 : 1, id]);
      }
      await conn.query('INSERT INTO reviews SET ?', [{ book_id: id, flag_id: primary.id, reviewer: user.id, decision: action === 'apply' ? 'accept_suggestion' : action === 'sendback' ? 'send_back' : 'accept', note: note ? String(note).slice(0, 1000) : null, is_spot_check: spot ? 1 : 0 }]);
      done.push(b.accession || `#${id}`);
    }
    await conn.commit();
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  if (action !== 'sendback') await loadRefData();
  return { ok: true, decided: done, skipped, action };
}

/* ===================================================================== Export data */
// Book records saved between two dates, as an Excel sheet (CSV) or MARC 21 text. Exporting changes nothing in the records.
const EXPORT_SCOPES = {
  accepted: { label: 'Accepted records only', where: `b.status IN ${ACCEPTED}` },
  all: { label: 'All saved records (including those waiting for review)', where: '1 = 1' },
};
const STATUS_TEXT = { entered: 'Saved', in_review: 'Waiting for review', sent_back: 'Sent back', accepted: 'Accepted', exported: 'Accepted', loaded: 'Accepted' };

/** The filters from the screen, checked. */
function exportFilter(qs = {}) {
  const today = localDate();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(qs.from || '') ? qs.from : today;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(qs.to || '') ? qs.to : today;
  if (to < from) throw bad('The "to" date is before the "from" date.');
  if (from > today || to > today) throw bad('Dates in the future have no records. Pick today or earlier.');
  const scope = EXPORT_SCOPES[qs.scope] ? qs.scope : 'accepted';
  // ?operators=OP-01,OP-04 (several), or the older ?operator=OP-01. None = everyone.
  const operators = [...new Set(String(qs.operators ?? qs.operator ?? '').split(',').map((x) => x.trim()).filter((x) => /^OP-\d+$/.test(x)))].slice(0, 200);
  const where = [`${sqlLocalDate('b.created_at')} BETWEEN ? AND ?`, EXPORT_SCOPES[scope].where];
  const params = [from, to];
  if (operators.length) { where.push('b.operator_id IN (?)'); params.push(operators); }
  return { from, to, scope, operators, where: where.join(' AND '), params };
}

/** Columns of the export: every field of the New record form, then who saved it, when, and its review status. */
function exportColumns() {
  const fields = getConfig().fields.filter((f) => f.visible && f.key !== 'quantity');
  return [
    ...fields.map((f) => ({ key: f.key, label: f.label, type: f.type })),
    { key: '_operator', label: 'Operator name' }, { key: '_operatorId', label: 'Operator ID' }, { key: '_saved', label: 'Saved on' }, { key: '_status', label: 'Status' },
  ];
}
const exportValue = (r, rec, key) => {
  if (key === 'accession') return r.accession || '';
  if (key === 'rfid') return r.rfid || '';
  if (key === '_operator') return r.operator_name || r.operator_id;
  if (key === '_operatorId') return r.operator_id || '';
  if (key === '_saved') return `${localDate(r.created_at)} ${timeLabel(r.created_at)}`;
  if (key === '_status') return STATUS_TEXT[r.status] || r.status;
  const fd = getConfig().fields.find((f) => f.key === key);
  if (fd?.type === 'checkbox') return rec.fields[key] === '1' ? 'Yes' : 'No';
  return rec.fields[key] ?? '';
};

async function exportPreview(qs) {
  const f = exportFilter(qs);
  const [[c]] = await db().query(
    `SELECT COUNT(*) n, MIN(b.created_at) first, MAX(b.created_at) last, COUNT(DISTINCT b.operator_id) ops, SUM(b.accession IS NULL) noAcc, SUM(b.cover_image_id IS NOT NULL) withImg
     FROM books b WHERE ${f.where}`, f.params);
  const [[w]] = await db().query(`SELECT COUNT(*) n FROM books b WHERE ${sqlLocalDate('b.created_at')} BETWEEN ? AND ? AND b.status IN ('in_review','sent_back')${f.operators.length ? ' AND b.operator_id IN (?)' : ''}`,
    f.operators.length ? [f.from, f.to, f.operators] : [f.from, f.to]);
  const rows = await q(`SELECT b.*, u.full_name operator_name FROM books b JOIN users u ON u.code = b.operator_id WHERE ${f.where} ORDER BY b.created_at, b.id LIMIT 8`, f.params);
  const cols = exportColumns();
  const ops = await q("SELECT u.code id, u.full_name name FROM users u WHERE u.role = 'operator' ORDER BY u.full_name");
  return {
    from: f.from, to: f.to, scope: f.scope, operatorFilter: f.operators, // ("operators" below is how many saved them)
    periodLabel: `${dayMonth(`${f.from}T12:00:00Z`)} to ${dayMonth(`${f.to}T12:00:00Z`)}`,
    count: n(c.n), operators: n(c.ops), withoutAccession: n(c.noAcc), withImage: n(c.withImg), imageMax: IMAGE_EXPORT_MAX, waiting: f.scope === 'accepted' ? n(w.n) : 0,
    scopes: Object.entries(EXPORT_SCOPES).map(([key, v]) => ({ key, label: v.label })),
    operatorList: ops,
    columns: cols.map((x) => x.label),
    sample: rows.map((r) => { const rec = rowToRecord(r); return cols.map((x) => String(exportValue(r, rec, x.key))); }),
  };
}

// Safe CSV cells (formula injection): see security.js
function marcRecord(r) {
  const f = rowToRecord(r).fields;
  const lines = ['=LDR  00000nam a2200000 a 4500'];
  const add = (tag, ind, subs) => { const s = subs.filter(([, v]) => v).map(([c, v]) => `$${c}${v}`).join(''); if (s) lines.push(`=${tag}  ${ind}${s}`); };
  add('020', '\\\\', [['a', f.isbn]]);
  add('082', '04', [['a', f.ddc]]);
  add('100', '1\\', [['a', f.author]]);
  add('245', '10', [['a', f.title], ['b', f.subtitle]]);
  add('250', '\\\\', [['a', f.edition]]);
  add('260', '\\\\', [['a', f.place], ['b', f.publisher], ['c', f.year]]);
  add('300', '\\\\', [['a', f.pages]]);
  add('490', '0\\', [['a', f.series]]);
  for (const k of String(f.keywords || '').split(/;\s*/).filter(Boolean)) add('650', '\\0', [['a', k]]);
  for (const a of String(f.otherAuthors || '').split(/;\s*/).filter(Boolean)) add('700', '1\\', [['a', a]]);
  add('852', '\\\\', [['h', f.callNumber], ['p', r.accession], ['x', r.rfid ? `RFID ${r.rfid}` : '']]);
  // Local note: who entered the record and when (operator name and ID)
  add('590', '\\\\', [['a', `Entered by ${r.operator_name || r.operator_id}${r.operator_name ? ` (${r.operator_id})` : ''} on ${localDate(r.created_at)}`]]);
  return lines.join('\n');
}

async function exportDownload(user, qs, res) {
  const f = exportFilter(qs);
  const rows = await q(`SELECT b.*, u.full_name operator_name FROM books b JOIN users u ON u.code = b.operator_id WHERE ${f.where} ORDER BY b.created_at, b.id`, f.params);
  if (!rows.length) throw bad('No records match these dates and filters, so there is nothing to export.');
  const name = `books_${f.from}_to_${f.to}${f.scope === 'all' ? '_all' : '_accepted'}`;
  let body; let ext; let type;
  if (qs.format === 'marc') {
    body = rows.map(marcRecord).join('\n\n'); ext = 'mrk'; type = 'text/plain; charset=utf-8';
  } else {
    const cols = exportColumns();
    body = `﻿${[cols.map((c) => csvCell(c.label)).join(','), ...rows.map((r) => { const rec = rowToRecord(r); return cols.map((c) => csvCell(exportValue(r, rec, c.key))).join(','); })].join('\r\n')}`;
    ext = 'csv'; type = 'text/csv; charset=utf-8';
  }
  await audit(user, 'export.download', 'books', null, undefined, { from: f.from, to: f.to, scope: f.scope, operators: f.operators.length ? f.operators : null, format: ext, records: rows.length });
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Disposition', `attachment; filename="${name}.${ext}"`);
  res.send(body);
}

/** Same records as the export, as a .zip folder: each book's image saved under its accession number. */
async function exportImagesDownload(user, qs, res) {
  const f = exportFilter(qs);
  const [[c]] = await db().query(`SELECT COUNT(*) n FROM books b WHERE ${f.where}`, f.params);
  if (!n(c.n)) throw bad('No records match these dates and filters, so there is nothing to export.');
  if (n(c.n) > IMAGE_EXPORT_MAX) throw bad(`${n(c.n).toLocaleString('en-IN')} records match. One image download can hold up to ${IMAGE_EXPORT_MAX.toLocaleString('en-IN')} at a time. Pick fewer dates, or one operator.`);
  const rows = await q(`SELECT b.id, b.accession, b.title, b.author, b.isbn, b.call_number, b.cover_image_id FROM books b WHERE ${f.where} ORDER BY b.accession_no IS NULL, b.accession_no, b.accession, b.id`, f.params);
  const name = `book_images_${f.from}_to_${f.to}${f.scope === 'all' ? '_all' : '_accepted'}`;
  try {
    const out = await streamImagesZip(rows, { folder: name, fileName: `${name}.zip`, res });
    await audit(user, 'export.images', 'books', null, undefined, { from: f.from, to: f.to, scope: f.scope, operators: f.operators.length ? f.operators : null, records: rows.length, files: out.files, withoutImage: out.withoutImage });
  } catch (e) {
    // The download has started, so no error message can be sent: stop it (the browser shows it as failed)
    console.error('Image export failed:', e.message);
    if (!res.headersSent) throw e;
    res.destroy(e);
  }
}

/* ===================================================================== Settings (A10) */
async function settings() {
  const p = await getProject();
  const [lists] = await Promise.all([
    one(`SELECT (SELECT COUNT(*) FROM approved_publishers WHERE status = 'approved') pub, (SELECT COUNT(*) FROM approved_publishers WHERE status = 'pending') pubPending,
                (SELECT COUNT(*) FROM approved_authors WHERE status = 'approved') aut, (SELECT COUNT(*) FROM approved_authors WHERE status = 'pending') autPending,
                (SELECT COUNT(*) FROM spelling_corrections) corr`),
  ]);
  const checks = await q('SELECT * FROM quality_checks ORDER BY sort_order');
  return {
    project: { name: p.name, startDate: p.startDate, totalDays: p.totalDays, totalBooks: p.totalBooks },
    shift: p.shift ? { start: p.shift.start.slice(0, 5), end: p.shift.end.slice(0, 5), lateAfter: p.shift.lateAfter.slice(0, 5), workDays: p.shift.workDays } : null,
    targets: p.settingsRows.filter((t) => t.setting_key !== 'idle').map((t) => ({ key: t.setting_key, label: t.label, sub: t.sub, value: t.value, type: t.value_type })),
    checks: checks.map((c) => ({ key: c.check_key, label: c.label, sub: c.description, on: !!c.enabled })),
    lists: { publishers: n(lists.pub), publishersPending: n(lists.pubPending), authors: n(lists.aut), authorsPending: n(lists.autPending), corrections: n(lists.corr) },
  };
}
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
async function saveProject(user, body) {
  const v = body || {};
  const change = {};
  if (v.name !== undefined) {
    if (!String(v.name).trim()) throw bad('Give the project a name.');
    if (String(v.name).trim().length > 150) throw bad('The project name can have at most 150 characters.');
    change.name = String(v.name).trim();
  }
  if (v.startDate !== undefined) {
    // The format and a real calendar day (2026-02-30 is refused, not sent to the database)
    const d = new Date(`${v.startDate}T00:00:00Z`);
    const ok = /^\d{4}-\d{2}-\d{2}$/.test(String(v.startDate)) && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v.startDate;
    if (!ok) throw bad('Start date is not a real date.');
    change.start_date = v.startDate;
  }
  for (const [k, col, lo, hi] of [['totalDays', 'length_days', 1, 3650], ['totalBooks', 'total_books', 1, 10000000]]) {
    if (v[k] !== undefined) { const x = Number(v[k]); if (!Number.isInteger(x) || x < lo || x > hi) throw bad(`${k === 'totalDays' ? 'Project length' : 'Books in the project'} must be a whole number from ${lo} to ${hi}.`); change[col] = x; }
  }
  const old = await one('SELECT * FROM projects WHERE id = 1');
  if (Object.keys(change).length) await db().query('UPDATE projects SET ? WHERE id = 1', [change]);
  await audit(user, 'project.update', 'project', 1, old, change);
}
async function saveShift(user, body) {
  const v = body || {};
  for (const k of ['start', 'end', 'lateAfter']) if (!TIME.test(v[k] || '')) throw bad('Times must look like 09:00.');
  if (v.end <= v.start) throw bad('The shift must end after it starts.');
  if (v.lateAfter < v.start || v.lateAfter > v.end) throw bad('"Late after" must be inside the shift.');
  const days = (Array.isArray(v.workDays) ? v.workDays : []).filter((d) => ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].includes(d));
  if (!days.length) throw bad('Pick at least one working day.');
  const change = { start_time: v.start, end_time: v.end, late_after: v.lateAfter, lunch_start: null, lunch_end: null, work_days: days.join(',') };
  const [r] = await db().query('UPDATE shifts SET ? WHERE project_id = 1', [change]);
  if (!r.affectedRows) await db().query('INSERT INTO shifts SET ?', [{ project_id: 1, name: 'Day shift', ...change }]);
  await audit(user, 'shift.update', 'shift', 1, undefined, change);
}
async function saveTarget(user, key, value) {
  const t = await one('SELECT * FROM settings WHERE project_id = 1 AND setting_key = ?', [key]);
  if (!t) throw bad('Not found.', 404);
  const v = String(value ?? '').trim();
  if (t.value_type === 'number' || t.value_type === 'percent' || t.value_type === 'minutes') {
    // A plain number ("1,200", "95", "95 %", "10 min"); text that merely contains digits ("abc5") is refused
    const m = /^([\d,]{1,12}(?:\.\d{1,2})?)\s*(%|[a-z]{0,10})$/i.exec(v);
    const x = m ? Number(m[1].replace(/,/g, '')) : NaN;
    if (t.value_type === 'minutes' && Number.isFinite(x) && (x < 1 || x > 1440)) throw bad(`${t.label} must be from 1 to 1440 minutes.`);
    if (!Number.isFinite(x) || x < 0 || (t.value_type === 'percent' && x > 100)) throw bad(`${t.label} must be a number${t.value_type === 'percent' ? ' from 0 to 100' : ''}.`);
    // Book targets are whole books; day-rate hours are up to 24, and a half day is shorter than a full day
    if (['daily', 'hourly'].includes(key) && (!Number.isInteger(x) || x < 1 || x > 100000)) throw bad(`${t.label} must be a whole number of books (1 or more), for example ${key === 'daily' ? '120' : '15'}.`);
    if (['full_day_hours', 'half_day_hours'].includes(key)) {
      if (!(x > 0 && x <= 24) || Math.round(x * 4) !== x * 4) throw bad(`${t.label} must be from 0.25 to 24 hours, in steps of a quarter hour (e.g. 6 or 3.5).`);
      const other = await one('SELECT value FROM settings WHERE project_id = 1 AND setting_key = ?', [key === 'full_day_hours' ? 'half_day_hours' : 'full_day_hours']);
      const o = Number(String(other?.value ?? '').replace(/[^0-9.]/g, ''));
      if (Number.isFinite(o) && o > 0) {
        if (key === 'half_day_hours' && x >= o) throw bad(`A half day (${x} h) must be shorter than a full day (${o} h).`);
        if (key === 'full_day_hours' && x <= o) throw bad(`A full day (${x} h) must be longer than a half day (${o} h).`);
      }
    }
  }
  await db().query('UPDATE settings SET value = ?, updated_by = ? WHERE project_id = 1 AND setting_key = ?', [v.replace(/\s+/g, ' ').slice(0, 100), user.id, key]);
  await audit(user, 'settings.update', 'setting', key, t.value, v);
}
/* ===================================================================== Operators (create and manage) */
const USERNAME = /^[a-z][a-z0-9._-]{2,29}$/;
const DOC_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
const DOC_MAX = 5 * 1024 * 1024;

/** "98765 43210", "+91 9876543210", "09876543210" -> "9876543210". Throws when it is not an Indian mobile number. */
function cleanMobile(raw) {
  let d = String(raw || '').replace(/[\s\-()]/g, '');
  if (d.startsWith('+91')) d = d.slice(3); else if (/^91\d{10}$/.test(d)) d = d.slice(2); else if (/^0\d{10}$/.test(d)) d = d.slice(1);
  if (!/^[6-9]\d{9}$/.test(d)) throw bad('Enter a 10-digit mobile number, for example 98765 43210.');
  return d;
}
/** { name, type, data (base64) } from the browser -> a row for user_documents, or throws. */
function readDocument(doc) {
  if (!doc?.data) return null;
  const type = String(doc.type || '').toLowerCase();
  if (!DOC_TYPES[type]) throw bad('The address proof must be a photo (JPG, PNG) or a PDF.');
  const buf = decodeBase64(doc.data);
  if (!buf.length) throw bad('The address proof file is empty.');
  if (!contentMatches(buf, type)) throw bad('The address proof file is not a real JPG, PNG, WebP or PDF. Choose the file again.');
  if (buf.length > DOC_MAX) throw bad('The address proof can be at most 5 MB. Take a smaller photo or scan.');
  const name = String(doc.name || `address-proof.${DOC_TYPES[type]}`).replace(/[^\w.\- ]+/g, '_').slice(0, 200);
  return { file_name: name, mime_type: type, size_bytes: buf.length, data: buf };
}
async function saveDocument(conn, code, doc, by, docType = 'address_proof') {
  await conn.query(
    `INSERT INTO user_documents (user_code, doc_type, file_name, mime_type, size_bytes, data, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE file_name = VALUES(file_name), mime_type = VALUES(mime_type), size_bytes = VALUES(size_bytes), data = VALUES(data), uploaded_by = VALUES(uploaded_by), uploaded_at = UTC_TIMESTAMP()`,
    [code, docType, doc.file_name, doc.mime_type, doc.size_bytes, doc.data, by]);
}

/* Photo of an operator or a contractor (optional). The browser makes it a small JPEG first. */
const PHOTO_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const PHOTO_MAX = 5 * 1024 * 1024;
/** { type, data (base64) } -> { file_name, mime_type, size_bytes, data }, null when none was sent, or throws. */
export function readPhoto(p) {
  if (!p?.data) return null;
  const type = String(p.type || '').toLowerCase();
  if (!PHOTO_TYPES[type]) throw bad('The photo must be a JPG, PNG or WebP picture.');
  const buf = decodeBase64(p.data);
  if (!buf.length) throw bad('The photo is empty. Choose it again.');
  if (!contentMatches(buf, type)) throw bad('The photo is not a real JPG, PNG or WebP picture. Choose it again.');
  if (buf.length > PHOTO_MAX) throw bad('The photo can be at most 5 MB.');
  return { file_name: `photo.${PHOTO_TYPES[type]}`, mime_type: type, size_bytes: buf.length, data: buf };
}
const optText = (v, max) => (v === undefined ? undefined : String(v ?? '').trim().slice(0, max) || null);
function sendPhoto(row, res, what) {
  if (!row) throw bad(`No photo for this ${what}.`, 404);
  res.setHeader('Content-Type', row.mime_type);
  res.setHeader('Cache-Control', 'private, max-age=86400'); // the address carries ?v=<upload time>, so a new photo gets a new address
  res.send(row.data);
}
async function saveContractorPhoto(id, body, user) {
  const photo = readPhoto(body?.photo);
  if (photo) {
    await db().query(
      `INSERT INTO contractor_photos (contractor_id, mime_type, size_bytes, data, uploaded_by) VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE mime_type = VALUES(mime_type), size_bytes = VALUES(size_bytes), data = VALUES(data), uploaded_by = VALUES(uploaded_by), uploaded_at = UTC_TIMESTAMP()`,
      [id, photo.mime_type, photo.size_bytes, photo.data, user?.id || null]);
  } else if (body?.removePhoto) await db().query('DELETE FROM contractor_photos WHERE contractor_id = ?', [id]);
  return photo ? 'saved' : body?.removePhoto ? 'removed' : undefined;
}
async function computerId(conn, pc) {
  if (!pc) return null;
  const code = String(pc).trim().toUpperCase().slice(0, 30);
  if (!code) return null;
  await conn.query('INSERT IGNORE INTO computers (project_id, code) VALUES (1, ?)', [code]);
  const [[c]] = await conn.query('SELECT id FROM computers WHERE code = ?', [code]);
  return c?.id || null;
}
async function mobileTaken(mobile, exceptCode) {
  const [[u]] = await db().query('SELECT full_name FROM users WHERE phone = ? AND code <> ?', [mobile, exceptCode || '']);
  return u?.full_name || null;
}

async function listOperators() {
  const std = await ensureRates();
  const rows = await q(
    `SELECT u.code id, u.username, u.full_name name, u.phone, u.status, u.last_login_at, u.created_at, c.code pc,
            d.file_name doc_name, d.mime_type doc_type, d.size_bytes doc_size, d.uploaded_at doc_at,
            o.address, ph.uploaded_at photo_at,
            (SELECT COUNT(*) FROM books b WHERE b.operator_id = u.code) records
            , ${BASIS_COLS}
     FROM users u JOIN operators o ON o.user_code = u.code LEFT JOIN computers c ON c.id = o.computer_id ${BASIS_JOIN}
     LEFT JOIN user_documents d ON d.user_code = u.code AND d.doc_type = 'address_proof'
     LEFT JOIN user_documents ph ON ph.user_code = u.code AND ph.doc_type = 'photo'
     WHERE u.role = 'operator' ORDER BY u.status = 'disabled', u.full_name`);
  const computers = await q("SELECT code FROM computers WHERE status = 'active' ORDER BY code");
  return {
    operators: rows.map((o) => ({
      id: o.id, name: o.name, username: o.username, mobile: o.phone || '', status: o.status, pc: o.pc || '',
      lastLogin: o.last_login_at ? `${dayMonth(o.last_login_at)}, ${timeLabel(o.last_login_at)}` : 'never',
      added: dayMonth(o.created_at), records: n(o.records),
      addressProof: o.doc_name ? { name: o.doc_name, type: o.doc_type, size: o.doc_size, uploaded: dayMonth(o.doc_at) } : null,
      address: o.address || '', photo: o.photo_at ? { v: new Date(o.photo_at).getTime() } : null,
      basis: basisOf(o),
    })),
    computers: computers.map((c) => c.code),
    contractors: (await listContractors()).map((k) => ({ id: k.id, name: k.name, terms: k.terms, status: k.status })),
    payTypes: Object.entries(PAY_TYPES).map(([k, v]) => ({ key: k, label: v.label, unit: v.unit, help: v.help })),
    engagements: Object.entries(ENGAGEMENTS).map(([k, v]) => ({ key: k, label: v.label })),
    workRoles: Object.entries(WORK_ROLES).map(([k, v]) => ({ key: k, label: v })),
    standardRates: std,
    // Names already used as "referred by", plus the admin logins, to pick from
    referrers: [...new Set([
      ...rows.flatMap((o) => String(o.referred_by || '').split(';').map((x) => x.trim())).filter(Boolean),
      ...(await q("SELECT full_name FROM users WHERE role IN ('admin','reviewer','librarian') AND status = 'active' ORDER BY full_name")).map((u) => u.full_name),
    ])],
  };
}

async function addOperator(user, body) {
  const name = String(body?.name || '').trim();
  const username = String(body?.username || '').trim().toLowerCase();
  const password = String(body?.password || '');
  if (!name) throw bad('Enter the operator name.');
  if (name.length > 120) throw bad('The name can have at most 120 characters.');
  const mobile = cleanMobile(body?.mobile);
  if (!USERNAME.test(username)) throw bad('Username: 3 to 30 small letters or digits, starting with a letter.');
  { const pp = passwordProblem(password, username); if (pp) throw bad(pp); }
  const doc = readDocument(body?.addressProof);
  const photo = readPhoto(body?.photo); // optional
  const address = optText(body?.address, 400) ?? null; // optional
  const basis = await readBasis({ engagement: 'contractor', ...body });
  const [[taken]] = await db().query('SELECT code FROM users WHERE username = ?', [username]);
  if (taken) throw bad('That username is already used. Choose another.');
  const other = await mobileTaken(mobile);
  if (other) throw bad(`This mobile number is already used by ${other}.`);
  const conn = await db().getConnection();
  let code;
  try {
    await conn.beginTransaction();
    const [[last]] = await conn.query("SELECT MAX(CAST(SUBSTRING(code, 4) AS UNSIGNED)) m FROM users WHERE code LIKE 'OP-%' FOR UPDATE");
    code = `OP-${String(n(last.m) + 1).padStart(2, '0')}`;
    const initials = name.split(/\s+/).map((x) => x[0]).join('').slice(0, 2).toUpperCase();
    const active = !!body?.active;
    await conn.query('INSERT INTO users SET ?', [{ code, username, password_hash: hashPassword(password), role: 'operator', full_name: name, initials, phone: mobile, status: active ? 'active' : 'pending', approved_by: active ? user.id : null, approved_at: active ? new Date() : null }]);
    await conn.query('INSERT INTO operators SET ?', [{ user_code: code, project_id: 1, computer_id: await computerId(conn, body?.pc), joined_on: localDate(), address, ...basis }]);
    if (doc) await saveDocument(conn, code, doc, user.id);
    if (photo) await saveDocument(conn, code, photo, user.id, 'photo');
    await conn.commit();
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  await audit(user, 'operator.add', 'user', code, undefined, { name, username, mobile, pc: body?.pc || null, address, photo: photo ? 'saved' : null, addressProof: doc ? doc.file_name : null, ...basis });
  return { ok: true, id: code };
}

async function updateOperator(user, code, body) {
  const [[u]] = await db().query("SELECT * FROM users WHERE code = ? AND role = 'operator'", [code]);
  if (!u) throw bad('Operator not found.', 404);
  const change = {};
  if (body.status) {
    if (!['pending', 'active', 'disabled'].includes(body.status)) throw bad('Unknown status.');
    change.status = body.status;
    if (body.status === 'active' && !u.approved_at) { change.approved_by = user.id; change.approved_at = new Date(); }
  }
  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name) throw bad('Enter the operator name.');
    if (name.length > 120) throw bad('The name can have at most 120 characters.');
    change.full_name = name.slice(0, 120);
    change.initials = name.split(/\s+/).map((x) => x[0]).join('').slice(0, 2).toUpperCase();
  }
  if (body.mobile !== undefined) {
    change.phone = cleanMobile(body.mobile);
    const other = await mobileTaken(change.phone, code);
    if (other) throw bad(`This mobile number is already used by ${other}.`);
  }
  if (body.password) { const pp = passwordProblem(body.password, u.username); if (pp) throw bad(pp); change.password_hash = hashPassword(body.password); }
  const doc = readDocument(body.addressProof);
  const photo = readPhoto(body.photo);
  const address = optText(body.address, 400); // undefined = not sent, keep it
  const basis = await readBasis(body);
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    if (Object.keys(change).length) await conn.query('UPDATE users SET ? WHERE code = ?', [change, code]);
    if (Object.keys(basis).length) await conn.query('UPDATE operators SET ? WHERE user_code = ?', [basis, code]);
    if (body.pc !== undefined) await conn.query('UPDATE operators SET computer_id = ? WHERE user_code = ?', [await computerId(conn, body.pc), code]);
    if (address !== undefined) await conn.query('UPDATE operators SET address = ? WHERE user_code = ?', [address, code]);
    if (doc) await saveDocument(conn, code, doc, user.id);
    else if (body.removeAddressProof) await conn.query("DELETE FROM user_documents WHERE user_code = ? AND doc_type = 'address_proof'", [code]);
    if (photo) await saveDocument(conn, code, photo, user.id, 'photo');
    else if (body.removePhoto) await conn.query("DELETE FROM user_documents WHERE user_code = ? AND doc_type = 'photo'", [code]);
    await conn.commit();
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
  // A new password or a login that is no longer active ends every open login of that operator at once
  if (change.password_hash || (change.status && change.status !== 'active')) await revokeUserSessions(code); else forgetUser(code);
  await audit(user, 'operator.update', 'user', code, undefined, {
    ...change, ...basis, password_hash: change.password_hash ? '(changed)' : undefined, pc: body.pc,
    addressProof: doc ? doc.file_name : body.removeAddressProof ? '(removed)' : undefined,
    address, photo: photo ? 'saved' : body.removePhoto ? '(removed)' : undefined,
  });
  return { ok: true };
}

async function sendAddressProof(code, res) {
  const [[d]] = await db().query("SELECT file_name, mime_type, data FROM user_documents WHERE user_code = ? AND doc_type = 'address_proof'", [code]);
  if (!d) throw bad('No address proof uploaded for this operator.', 404);
  res.setHeader('Content-Type', d.mime_type);
  res.setHeader('Content-Disposition', `inline; filename="${d.file_name.replace(/"/g, '')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(d.data);
}

/* ===================================================================== Name lists */
const LISTS = {
  publishers: { table: 'approved_publishers', col: 'name' },
  authors: { table: 'approved_authors', col: 'name' },
};
async function listGet(kind, search) {
  if (kind === 'corrections') {
    return { kind, items: (await q('SELECT wrong, correct FROM spelling_corrections WHERE (? = \'\' OR wrong LIKE ? OR correct LIKE ?) ORDER BY wrong LIMIT 500', [search || '', `%${search || ''}%`, `%${search || ''}%`])).map((r) => ({ id: r.wrong, name: r.wrong, correct: r.correct, status: 'approved' })) };
  }
  const L = Object.hasOwn(LISTS, kind) ? LISTS[kind] : null; if (!L) throw bad('Unknown list.', 404);
  const items = await q(`SELECT id, name, status, added_by, created_at FROM ?? WHERE (? = '' OR name LIKE ?) ORDER BY status = 'pending' DESC, name LIMIT 1000`, [L.table, search || '', `%${search || ''}%`]);
  return { kind, items: items.map((r) => ({ id: r.id, name: r.name, status: r.status, addedBy: r.added_by, added: dayMonth(r.created_at) })) };
}
async function listAdd(user, kind, body) {
  const name = String(body?.name || '').trim();
  if (!name) throw bad('Type a name.');
  if (kind === 'corrections') {
    const correct = String(body?.correct || '').trim();
    if (!/^[A-Za-z'’-]{2,80}$/.test(name) || !/^[A-Za-z'’ -]{2,80}$/.test(correct)) throw bad('Type the wrong spelling and the right one (letters only).');
    if (name.toLowerCase() === correct.trim().toLowerCase()) throw bad(`The wrong spelling and the right one are the same ("${name}"). Type the misspelt word on the left and the correct word on the right.`);
    const [[had]] = await db().query('SELECT correct FROM spelling_corrections WHERE wrong = ?', [name.toLowerCase()]);
    if (had && had.correct.toLowerCase() === correct.toLowerCase()) throw bad(`"${name}" → "${had.correct}" is already on the list.`);
    if (had && body?.replace !== true) throw Object.assign(bad(`"${name}" is already on the list as "${name.toLowerCase()} → ${had.correct}". Replace it with "${correct}"?`, 409), { code: 'EXISTS' });
    await db().query('INSERT INTO spelling_corrections (wrong, correct) VALUES (?, ?) ON DUPLICATE KEY UPDATE correct = VALUES(correct)', [name.toLowerCase(), correct]);
  } else {
    const L = Object.hasOwn(LISTS, kind) ? LISTS[kind] : null; if (!L) throw bad('Unknown list.', 404);
    if (kind === 'authors' && !name.includes(',')) throw bad('Write authors surname first, with a comma: "Kernighan, Brian W."');
    await db().query(`INSERT INTO ?? (name, status, added_by, approved_by) VALUES (?, 'approved', ?, ?) ON DUPLICATE KEY UPDATE status = 'approved', approved_by = VALUES(approved_by)`, [L.table, name.slice(0, 255), user.id, user.id]);
  }
  await audit(user, 'list.add', kind, name);
  await loadRefData();
}
async function listChange(user, kind, id, action) {
  if (kind === 'corrections') {
    if (action !== 'delete') throw bad('Unknown action.');
    await db().query('DELETE FROM spelling_corrections WHERE wrong = ?', [String(id)]);
  } else {
    const L = Object.hasOwn(LISTS, kind) ? LISTS[kind] : null; if (!L) throw bad('Unknown list.', 404);
    if (action === 'approve') await db().query("UPDATE ?? SET status = 'approved', approved_by = ? WHERE id = ?", [L.table, user.id, Number(id)]);
    else if (action === 'delete') await db().query('DELETE FROM ?? WHERE id = ?', [L.table, Number(id)]);
    else throw bad('Unknown action.');
  }
  await audit(user, `list.${action}`, kind, id);
  await loadRefData();
}

/* ===================================================================== Alerts (bell) */
/**
 * The bell: what needs the admin's attention.
 *   now     live problems on the floor (the same as Live floor): break over the allowance, not saving
 *   today   late logins
 *   earlier notes kept in the alerts table (an operator's question on a sent-back record), newest first
 * Each item: { id, kind, tone, title, who, text, when, link, read }. The red count = live problems + unread notes.
 */
const ALERT_INFO = {
  long_break: { title: 'Break over the allowance', tone: 'amber', link: '/admin/live-floor' },
  no_save: { title: 'No record saved for a while', tone: 'amber', link: '/admin/live-floor' },
  late_login: { title: 'Late login', tone: 'amber', link: '/admin/attendance' },
  left_early: { title: 'Left early', tone: 'amber', link: '/admin/attendance' },
  sent_back: { title: 'Question on a sent-back record', tone: 'blue', link: '/admin/review-queue' },
  low_rft: { title: 'Error-free % is low', tone: 'red', link: '/admin/overview' },
  system: { title: 'System', tone: 'gray', link: null },
};
async function alerts() {
  const p = await getProject();
  const [st, rows] = await Promise.all([
    floorState(p),
    q('SELECT a.*, u.full_name FROM alerts a LEFT JOIN users u ON u.code = a.operator_code ORDER BY a.read_at IS NULL DESC, a.created_at DESC LIMIT 30'),
  ]);
  const item = (kind, x) => ({ kind, tone: ALERT_INFO[kind]?.tone || 'gray', title: ALERT_INFO[kind]?.title || 'Notice', link: ALERT_INFO[kind]?.link || null, ...x });
  const now = st.filter((o) => o.alertKind && !o.now.out)
    .map((o) => item(o.alertKind, { id: `now-${o.id}`, who: o.name, text: o.alertText, when: 'Now', read: false }));
  const today = st.filter((o) => o.att?.login_at && o.att.late_minutes > 0)
    .map((o) => item('late_login', { id: `late-${o.id}`, who: o.name, text: `Logged in at ${timeLabel(o.att.login_at)}, ${o.att.late_minutes} min after the shift start.`, when: `Today, ${timeLabel(o.att.login_at)}`, read: true }));
  const early = st.filter((o) => o.att?.logout_at && o.att.left_early)
    .map((o) => { const m = earlyMinutes(p, o.att); return item('left_early', { id: `early-${o.id}`, who: o.name, text: `Logged out at ${timeLabel(o.att.logout_at)}${m ? `, ${minText(m)} before the shift end` : ', before the shift end'}.`, when: `Today, ${timeLabel(o.att.logout_at)}`, read: true }); });
  const earlier = rows.map((r) => item(r.alert_type, {
    id: r.id, who: r.full_name || '',
    // Stored messages start with the operator's name ("Ravi asks about …"); the name is shown on its own line
    text: r.full_name && r.message.startsWith(`${r.full_name} `) ? r.message.slice(r.full_name.length + 1).replace(/^./, (c) => c.toUpperCase()) : r.message,
    when: `${r.created_at && localDate(new Date(r.created_at)) === p.today ? 'Today' : dayMonth(r.created_at)}, ${timeLabel(r.created_at)}`, read: !!r.read_at,
  }));
  return {
    unread: now.length + earlier.filter((x) => !x.read).length,
    groups: [
      { key: 'now', label: 'Needs attention now', items: now },
      { key: 'today', label: 'Late logins today', items: today },
      { key: 'early', label: 'Left early today', items: early },
      { key: 'notes', label: 'Messages from operators', items: earlier },
    ].filter((g) => g.items.length),
  };
}

/* ===================================================================== Routes */
/* ===================================================================== Audit log (Settings > Security) */
const AUDIT_GROUPS = ['operator', 'payment', 'contractor', 'settings', 'project', 'shift', 'check', 'list', 'tag_writing', 'email', 'export', 'backup', 'form', 'record', 'deny'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const jsonOf = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return String(v); } };
export async function auditLog(query = {}) {
  const page = Math.max(1, Math.min(10000, parseInt(query.page, 10) || 1));
  const size = [10, 25, 50, 100].includes(Number(query.size)) ? Number(query.size) : 25;
  const where = []; const args = [];
  const group = String(query.group || '');
  if (group) {
    if (!AUDIT_GROUPS.includes(group)) throw bad('Unknown kind of change.');
    where.push('(a.action = ? OR a.action LIKE ?)'); args.push(group, `${group}.%`);
  }
  const who = String(query.user || '');
  if (who === 'system') where.push('a.user_code IS NULL');
  else if (who) { if (!/^[A-Za-z0-9_-]{1,20}$/.test(who)) throw bad('Unknown person.'); where.push('a.user_code = ?'); args.push(who); }
  const today = localDate();
  for (const k of ['from', 'to']) {
    const v = query[k];
    if (!v) continue;
    if (!DAY.test(v) || Number.isNaN(Date.parse(v))) throw bad(`"${k === 'from' ? 'From' : 'To'}" is not a valid date.`);
    if (v > today) throw bad('Dates cannot be in the future.');
  }
  if (query.from && query.to && query.to < query.from) throw bad('"To" must be on or after "From".');
  if (query.from) { where.push(`${sqlLocalDate('a.created_at')} >= ?`); args.push(query.from); }
  if (query.to) { where.push(`${sqlLocalDate('a.created_at')} <= ?`); args.push(query.to); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [rows, total, people] = await Promise.all([
    q(`SELECT a.id, a.user_code, u.full_name name, u.role, a.action, a.entity, a.entity_id, a.old_value, a.new_value, a.ip_address, a.created_at
       FROM audit_log a LEFT JOIN users u ON u.code = a.user_code ${w} ORDER BY a.id DESC LIMIT ? OFFSET ?`, [...args, size, (page - 1) * size]),
    one(`SELECT COUNT(*) n FROM audit_log a ${w}`, args),
    q(`SELECT DISTINCT a.user_code id, u.full_name name FROM audit_log a LEFT JOIN users u ON u.code = a.user_code WHERE a.user_code IS NOT NULL ORDER BY name`),
  ]);
  return {
    page, size, total: n(total?.n), pages: Math.max(1, Math.ceil(n(total?.n) / size)),
    groups: AUDIT_GROUPS, people,
    rows: rows.map((r) => ({
      id: r.id, by: r.user_code ? { id: r.user_code, name: r.name || r.user_code, role: r.role } : null,
      action: r.action, entity: r.entity, entityId: r.entity_id,
      old: jsonOf(r.old_value), new: jsonOf(r.new_value), ip: r.ip_address,
      date: localDate(r.created_at), time: timeLabel(r.created_at),
    })),
  };
}

export function registerAdminRoutes(app, { wrap, requireRole }) {
  const get = (path, fn) => app.get(path, wrap(fn));
  const post = (path, fn) => app.post(path, wrap(fn));
  const put = (path, fn) => app.put(path, wrap(fn));

  app.get('/api/project', requireRole('admin', 'operator'), wrap(async (_req, res) => res.json(await projectSummary())));

  get('/api/admin/overview', async (_req, res) => res.json(await overview()));
  get('/api/admin/live-floor', async (_req, res) => res.json(await liveFloor()));
  get('/api/admin/hourly', async (req, res) => res.json(await hourly(req.query.date)));
  get('/api/admin/attendance', async (req, res) => res.json(await attendance(req.query.date)));
  get('/api/admin/audit-log', async (req, res) => res.json(await auditLog(req.query)));
  // System log (Settings > Security & backups): errors, refused requests, logins, browser errors, background jobs
  get('/api/admin/system-log', async (req, res) => res.json(await readAppLog(req.query)));
  get('/api/admin/system-log.csv', async (req, res) => {
    const rows = await appLogRows(req.query);
    const head = ['Time', 'Level', 'Kind', 'Message', 'User', 'Role', 'IP address', 'Method', 'Address', 'Status', 'Time taken (ms)', 'Reference', 'Details'];
    const at = (d) => new Date(d).toLocaleString('en-IN', { timeZone: process.env.APP_TIMEZONE || 'Asia/Kolkata', hour12: false });
    const lines = [head.map(csvCell).join(','), ...rows.map((r) => [at(r.at), r.level, r.category, r.message, r.user?.name || '', r.user?.role || '', r.ip || '', r.method || '', r.path || '', r.status ?? '', r.ms ?? '', r.ref || '', r.details ? JSON.stringify(r.details) : ''].map(csvCell).join(','))];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="system-log-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(`﻿${lines.join('\r\n')}\r\n`);
  });
  get('/api/admin/review-queue', async (req, res) => res.json(await reviewQueue(req.query.type || 'all')));
  post('/api/admin/review/decide', async (req, res) => res.json(await decide(req.user, req.body || {})));
  get('/api/admin/export', async (req, res) => res.json(await exportPreview(req.query)));
  get('/api/admin/export/download', async (req, res) => exportDownload(req.user, req.query, res));
  get('/api/admin/export/images', async (req, res) => exportImagesDownload(req.user, req.query, res));
  get('/api/admin/payment/people', async (req, res) => res.json(await payDue(req.query.upTo)));
  get('/api/admin/payment/people.csv', async (req, res) => payDueCsv(req.query.upTo, res));
  post('/api/admin/payment/approve', async (req, res) => {
    const r = await approvePayments(req.user, req.body || {});
    await audit(req.user, 'payment.approve', 'pay_payments', null, undefined, { ...req.body, total: r.amount });
    res.json(r);
  });
  post('/api/admin/payment/payments/:id/cancel', async (req, res) => {
    await cancelPayment(req.user, req.params.id, req.body?.reason);
    await audit(req.user, 'payment.cancel', 'pay_payments', req.params.id, undefined, { reason: req.body?.reason || null });
    res.json({ ok: true });
  });
  get('/api/admin/payment/rates', async (_req, res) => res.json(await getRates()));
  put('/api/admin/payment/rates', async (req, res) => {
    const r = await saveRates(req.body || {});
    await audit(req.user, 'payment.rates', 'pay_rates', 1, undefined, r);
    res.json(await getRates());
  });
  get('/api/admin/contractors', async (_req, res) => res.json({ contractors: await listContractors(), standardRates: await ensureRates(), payTypes: Object.entries(PAY_TYPES).map(([k, v]) => ({ key: k, label: v.label, unit: v.unit, help: v.help })) }));
  // The photo is checked before anything is saved; the audit log keeps "photo: saved/removed", not the picture
  const contractorAudit = ({ photo: _p, removePhoto: _r, ...rest } = {}, photo) => ({ ...rest, photo });
  get('/api/admin/contractors/:id/photo', async (req, res) => sendPhoto((await q('SELECT mime_type, data FROM contractor_photos WHERE contractor_id = ?', [Number(req.params.id) || 0]))[0], res, 'contractor'));
  get('/api/admin/operators/:id/photo', async (req, res) => sendPhoto((await q("SELECT mime_type, data FROM user_documents WHERE user_code = ? AND doc_type = 'photo'", [req.params.id]))[0], res, 'operator'));
  post('/api/admin/contractors', async (req, res) => {
    readPhoto(req.body?.photo);
    const id = await saveContractor(null, req.body);
    const photo = await saveContractorPhoto(id, req.body, req.user);
    await audit(req.user, 'contractor.add', 'contractor', id, undefined, contractorAudit(req.body, photo));
    res.json({ ok: true, id });
  });
  put('/api/admin/contractors/:id', async (req, res) => {
    readPhoto(req.body?.photo);
    const id = await saveContractor(req.params.id, req.body);
    const photo = await saveContractorPhoto(id, req.body, req.user);
    await audit(req.user, 'contractor.update', 'contractor', id, undefined, contractorAudit(req.body, photo));
    res.json({ ok: true, id });
  });
  get('/api/admin/reports', async (_req, res) => res.json({ reports: REPORTS }));
  get('/api/admin/reports/:kind/csv', async (req, res) => reportCsv(req.params.kind, req.query.from, req.query.to, res, req.query.op));
  get('/api/admin/reports/:kind/xlsx', async (req, res) => reportXlsx(req.params.kind, req.query.from, req.query.to, res, req.query.op));
  get('/api/admin/reports/:kind/pdf', async (req, res) => reportPdf(req.params.kind, req.query.from, req.query.to, res, req.query.op));
  get('/api/admin/reports/:kind', async (req, res) => res.json(await report(req.params.kind, req.query.from, req.query.to, req.query.op)));
  // Email reports: mail server, schedules (which reports, to whom, every day / week / month), log
  get('/api/admin/email', async (_req, res) => res.json(await emailOverview()));
  put('/api/admin/email/settings', async (req, res) => {
    await saveEmailSettings(req.user, req.body || {});
    const { password: _pw, ...logged } = req.body || {};
    await audit(req.user, 'email.settings', 'email_settings', 1, undefined, { ...logged, password: req.body?.password ? '(changed)' : undefined });
    res.json(await emailOverview());
  });
  post('/api/admin/email/test', async (req, res) => res.json(await sendTestEmail(req.user, req.body || {})));
  post('/api/admin/email/schedules', async (req, res) => {
    const id = await saveSchedule(req.user, null, req.body || {});
    await audit(req.user, 'email.schedule.add', 'email_schedule', id, undefined, req.body);
    res.json(await emailOverview());
  });
  put('/api/admin/email/schedules/:id', async (req, res) => {
    await saveSchedule(req.user, req.params.id, req.body || {});
    await audit(req.user, 'email.schedule.update', 'email_schedule', req.params.id, undefined, req.body);
    res.json(await emailOverview());
  });
  post('/api/admin/email/schedules/:id/on', async (req, res) => {
    await setScheduleOn(req.params.id, !!req.body?.on);
    await audit(req.user, 'email.schedule.toggle', 'email_schedule', req.params.id, undefined, { on: !!req.body?.on });
    res.json(await emailOverview());
  });
  post('/api/admin/email/schedules/:id/delete', async (req, res) => {
    await deleteSchedule(req.params.id);
    await audit(req.user, 'email.schedule.delete', 'email_schedule', req.params.id);
    res.json(await emailOverview());
  });
  post('/api/admin/email/schedules/:id/send', async (req, res) => {
    const r = await sendScheduleNow(req.user, req.params.id);
    res.json({ ...r, overview: await emailOverview() });
  });
  get('/api/admin/settings', async (_req, res) => res.json(await settings()));
  put('/api/admin/settings/project', async (req, res) => { await saveProject(req.user, req.body); res.json(await settings()); });
  put('/api/admin/settings/shift', async (req, res) => { await saveShift(req.user, req.body); res.json(await settings()); });
  put('/api/admin/settings/targets/:key', async (req, res) => { await saveTarget(req.user, req.params.key, req.body?.value); res.json({ ok: true }); });
  put('/api/admin/settings/checks/:key', async (req, res) => {
    const [r] = await db().query('UPDATE quality_checks SET enabled = ?, updated_by = ? WHERE check_key = ?', [req.body?.on ? 1 : 0, req.user.id, req.params.key]);
    if (!r.affectedRows) return res.status(404).json({ error: 'Not found' });
    await audit(req.user, 'check.toggle', 'quality_check', req.params.key, undefined, { on: !!req.body?.on });
    await loadRefData();
    res.json({ ok: true });
  });
  // Settings > RFID reader: which operator logins may write accession numbers to tags (only people with a reader on their PC)
  const tagWriters = async () => ({
    operators: (await q(`SELECT u.code id, u.full_name name, u.status, c.code pc, o.tag_writing on_ FROM users u
      JOIN operators o ON o.user_code = u.code LEFT JOIN computers c ON c.id = o.computer_id
      WHERE u.role = 'operator' ORDER BY u.status = 'disabled', u.full_name`))
      .map((r) => ({ id: r.id, name: r.name, pc: r.pc || '', pending: r.status === 'pending', disabled: r.status === 'disabled', on: !!r.on_ })),
  });
  get('/api/admin/tag-writers', async (_req, res) => res.json(await tagWriters()));
  put('/api/admin/tag-writers/:id', async (req, res) => {
    const on = req.body?.on === true;
    if (!(await setTagWriting(req.params.id, on))) return res.status(404).json({ error: 'Operator not found.' });
    await audit(req.user, 'tag_writing.toggle', 'operator', req.params.id, undefined, { on });
    res.json(await tagWriters());
  });
  get('/api/admin/operators', async (_req, res) => res.json(await listOperators()));
  get('/api/admin/operators/:id/address-proof', async (req, res) => sendAddressProof(req.params.id, res));
  post('/api/admin/operators', async (req, res) => res.json(await addOperator(req.user, req.body)));
  put('/api/admin/operators/:id', async (req, res) => res.json(await updateOperator(req.user, req.params.id, req.body || {})));
  get('/api/admin/lists/:kind', async (req, res) => res.json(await listGet(req.params.kind, String(req.query.q || '').slice(0, 60))));
  post('/api/admin/lists/:kind', async (req, res) => { await listAdd(req.user, req.params.kind, req.body); res.json(await listGet(req.params.kind, '')); });
  post('/api/admin/lists/:kind/:id/:action', async (req, res) => { await listChange(req.user, req.params.kind, req.params.id, req.params.action); res.json(await listGet(req.params.kind, '')); });
  get('/api/admin/alerts', async (_req, res) => res.json(await alerts()));
  post('/api/admin/alerts/read', async (req, res) => { await db().query('UPDATE alerts SET read_at = UTC_TIMESTAMP(), read_by = ? WHERE read_at IS NULL', [req.user.id]); res.json(await alerts()); });
}
