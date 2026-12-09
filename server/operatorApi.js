// Operator side: login screen facts, My day, breaks, end of shift, sent back to me. All from MySQL.
import { db, rowToRecord } from './db.js';
import { getProject, projectCounts, todayAttendance, toggleBreak, endShift, segmentsOf, totals, recordActivity, ensureShiftToday, overtimeOf, isWorkDay, breakList, earlyMinutes } from './shift.js';
import { payDue } from './pay.js';
import { localDate, timeLabel, dayLabel, hourDec, decLabel, dur, sqlLocalDate, sqlLocalHour, timeToDec, addDays, weekdayOf } from './time.js';
import { FLAG_LABEL } from './workflow.js';
import { noteReader } from './readers.js';
import { endSession } from './auth.js';
import { sendBackEditable } from '../shared/sendBack.js';

/** Minutes as text: under an hour "45 min", else "1 h 04 m". */
const hm = (min) => { const m = Math.max(0, Math.round(min || 0)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} m`; };
const pct1 = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : 0);

// What to tell an operator about their most common kind of flag today
const TIPS = {
  isbn: 'Most of your flags today are ISBN digits. Scan the barcode on the back cover instead of typing it.',
  spelling: 'Most of your flags today are spellings. Pick publisher names from the suggestions and use "Change it" when offered.',
  ddc: 'Your DDC numbers often differ from the suggestion. Read the AI reason before saving, and ask the librarian when unsure.',
  format: 'Watch the formats: author surname first with a comma, and a 4-digit year.',
  duplicate: 'Several books looked like duplicates. Check the accession register for another copy before entering.',
  empty: 'Some records had empty fields. Fill every field printed in the book.',
};

/** Book row -> line for "Last records you saved". */
const recentRow = (r) => ({
  key: String(r.id), acc: r.accession || '', title: r.title || '', saved: timeLabel(r.created_at), copy: r.copy_no || 1, copies: r.copies || 1,
  result: { label: r.result_label || 'Saved', tone: r.result_tone || 'gray' },
});

export async function myDay(code) {
  const pool = db();
  const project = await getProject();
  const today = localDate();
  const [[[op]], att, [[c]], [hours], [recent], [[sb]], [[top]], [[acc]]] = await Promise.all([
    pool.query('SELECT daily_target FROM operators WHERE user_code = ?', [code]),
    todayAttendance(code, today),
    // n = copies saved (each copy is a record); books = titles entered (copies saved together with a quantity count once)
    pool.query(`SELECT COUNT(*) n, SUM(flag_count > 0) flagged, COUNT(DISTINCT COALESCE(batch_id, CONCAT('#', id))) books
                FROM books WHERE operator_id = ? AND ${sqlLocalDate('created_at')} = ?`, [code, today]),
    pool.query(`SELECT ${sqlLocalHour('created_at')} h, COUNT(*) n FROM books WHERE operator_id = ? AND ${sqlLocalDate('created_at')} = ? GROUP BY h`, [code, today]),
    pool.query('SELECT id, accession, title, created_at, result_label, result_tone, copy_no, copies FROM books WHERE operator_id = ? ORDER BY created_at DESC, id DESC LIMIT 10', [code]),
    pool.query("SELECT COUNT(*) n FROM send_backs WHERE operator_code = ? AND status = 'waiting'", [code]),
    pool.query(`SELECT f.flag_type t, COUNT(*) n FROM book_flags f JOIN books b ON b.id = f.book_id
                WHERE b.operator_id = ? AND ${sqlLocalDate('f.created_at')} = ? AND f.flag_type NOT IN ('spot','other') GROUP BY f.flag_type ORDER BY n DESC LIMIT 1`, [code, today]),
    pool.query(`SELECT COUNT(*) n FROM books WHERE operator_id = ? AND status IN ('accepted','exported','loaded') AND ${sqlLocalDate('created_at')} = ?`, [code, today]),
  ]);
  const segs = att ? (await segmentsOf([att.id]))[att.id] || [] : [];
  const t = totals(segs);
  const open = segs.find((s) => !s.ended_at);
  const saved = Number(c.n || 0);
  const flagged = Number(c.flagged || 0);
  const target = op?.daily_target || project.targets.daily;
  const sh = project.shift;
  const startH = sh ? Math.floor(sh.startDec) : 9;
  const nowH = hourDec();
  const lastH = Math.min(sh ? Math.ceil(sh.endDec) - 1 : 17, Math.floor(nowH));
  const byHour = Object.fromEntries(hours.map((h) => [h.h, Number(h.n)]));
  // Shift hours up to now, widened to every hour that has records (e.g. a book saved after the shift ended)
  const recHours = hours.filter((h) => Number(h.n) > 0).map((h) => Number(h.h));
  const fromH = Math.min(startH, ...recHours);
  const toH = Math.max(startH, lastH, ...recHours);
  const perHour = [];
  for (let h = fromH; h <= toH; h++) perHour.push({ h: String(((h + 11) % 12) + 1) + (h === Math.floor(nowH) ? ' now' : ''), hour: h, v: byHour[h] || 0, now: h === Math.floor(nowH) });
  const kindCode = { entering: 'e', break: 'b', lunch: 'b', idle: 'b', away: 'n' }; // lunch / idle: days from before they were removed
  const rft = saved ? pct1(saved - flagged, saved) : 0;
  return {
    date: dayLabel(new Date()),
    projectName: project.name,
    loginTime: att?.login_at ? timeLabel(att.login_at) : '',
    lateMinutes: att?.late_minutes || 0,
    timeEntering: dur(t.entering),
    breakMin: Math.round(t.break / 60),
    saved, target, rft, goal: project.targets.rft, flagged, books: Number(c.books || 0),
    sentBack: Number(sb.n || 0),
    onBreak: open?.kind === 'break',
    breakSince: open?.kind === 'break' ? open.started_at : null,
    breaksToday: breakList(segs),
    // Set by the shift time, not by the operator: logged in before the shift start
    shiftStartsAt: open?.kind === 'away' && sh ? decLabel(sh.startDec) : null,
    shiftEnded: !!att?.logout_at,
    shiftStart: sh?.startDec ?? 9, shiftEndAt: sh?.endDec ?? 17.5, // hours, for the timeline (shiftEnd below is the End shift summary)
    timeline: segs.map((s) => [hourDec(s.started_at), s.ended_at ? hourDec(s.ended_at) : nowH, kindCode[s.kind] || 'e']),
    nowAt: nowH,
    perHour,
    tip: top ? TIPS[top.t] || `Most of your flags today are "${FLAG_LABEL[top.t] || top.t}".` : saved ? 'No flags so far today. Keep it up.' : 'Scan the ISBN barcode first: the book details fill in by themselves.',
    recent: recent.map(recentRow),
    shiftEnd: {
      loggedIn: att?.login_at ? timeLabel(att.login_at) : '—',
      late: att?.late_minutes ? `${hm(att.late_minutes)} late` : 'on time',
      logout: timeLabel(new Date()),
      shiftEnds: sh ? `shift ends ${decLabel(sh.endDec)}` : '',
      // Ending now, before the shift end: by how much (a day off has no end)
      leftEarlyBy: (() => {
        if (!sh || !isWorkDay(project, today)) return '';
        const m = Math.round((sh.endDec - nowH) * 60);
        return m > 0 ? hm(m) : '';
      })(),
      entering: dur(t.entering), breaks: `breaks ${hm(t.break / 60)}`,
      saved, target, rft, goal: project.targets.rft,
      acceptedSoFar: Number(acc.n || 0), // earned today: GET /operator/:id/earned-today (worked out on the pay terms)
      stillBack: Number(sb.n || 0),
    },
  };
}

/**
 * Earned today, on the operator's own pay terms (the same sums as Contractor payment): earned up to today minus
 * earned up to yesterday. Asked for by the End shift summary only (it reads the whole pay sheet).
 */
export async function earnedToday(code) {
  const today = localDate();
  const [upToday, upYesterday] = await Promise.all([payDue(today), payDue(addDays(today, -1))]);
  const mine = (d) => d.groups.flatMap((g) => g.rows).find((r) => r.id === code);
  const t2 = mine(upToday); const y2 = mine(upYesterday);
  if (!t2?.payType) return { earned: '—', note: t2?.basis?.engagement === 'staff' ? 'on payroll' : 'pay terms not set' };
  const v = Math.max(0, Math.round(((t2.earned || 0) - (y2?.payType === t2.payType ? y2.earned || 0 : 0)) * 100) / 100);
  return {
    earned: `₹${v.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`,
    note: t2.payType === 'per_book' ? `books accepted today × ${t2.basis.terms.label.replace('per book', 'a book')}` : t2.payType === 'project' ? 'paid as one project amount' : t2.basis.terms.label,
  };
}

/** Facts for the login screen (shown before login, so nothing personal). */
export async function loginInfo() {
  const project = await getProject();
  const counts = await projectCounts();
  const sh = project.shift;
  return {
    projectName: project.name,
    shift: sh ? `${decLabel(sh.startDec)} to ${decLabel(sh.endDec)}` : '',
    shiftStart: sh?.startDec ?? null, lateAfter: sh ? timeToDec(sh.lateAfter) : null,
    target: project.targets.daily, rftGoal: project.targets.rft,
    day: project.day, totalDays: project.totalDays, entered: counts.entered, totalBooks: project.totalBooks, waitingReview: counts.in_review,
    now: hourDec(),
  };
}

const parseObj = (v) => (typeof v === 'string' ? JSON.parse(v || '{}') : (v || {}));

/**
 * The fields the operator may change on a record that is sent back: the ones the reviewer questioned
 * (and those that follow from them). null = every field (nothing particular questioned, or not sent back).
 */
export async function sentBackEditable(bookId) {
  const [rows] = await db().query(
    `SELECT s.original_values, f.field_key FROM send_backs s LEFT JOIN book_flags f ON f.id = s.flag_id
     WHERE s.book_id = ? AND s.status = 'waiting' ORDER BY s.id DESC LIMIT 1`, [bookId]);
  if (!rows.length) return null;
  return sendBackEditable([rows[0].field_key, ...Object.keys(parseObj(rows[0].original_values))]);
}

/** Sent back to me: each record with the reviewer's note and the values that were questioned. */
export async function sentBackList(code) {
  const [rows] = await db().query(
    `SELECT s.id sid, s.note, s.original_values, s.sent_at, s.flag_id, u.full_name sender, u.initials sender_initials,
            f.flag_type, f.title flag_title, f.field_key, b.*
     FROM send_backs s JOIN books b ON b.id = s.book_id JOIN users u ON u.code = s.sent_by LEFT JOIN book_flags f ON f.id = s.flag_id
     WHERE s.operator_code = ? AND s.status = 'waiting' ORDER BY s.sent_at`, [code]);
  return rows.map((r) => {
    const rec = rowToRecord(r);
    return {
      key: rec.key, acc: rec.acc, title: rec.title,
      flag: FLAG_LABEL[r.flag_type] || 'Sent back', field: r.field_key || null,
      savedAt: timeLabel(r.created_at), savedDate: localDate(r.created_at), shelf: rec.fields.callNumber || '',
      note: { from: r.sender, initials: r.sender_initials || '', time: timeLabel(r.sent_at), text: r.note },
      original: parseObj(r.original_values),
      // Only the questioned fields can be changed (null = all)
      editable: sendBackEditable([r.field_key, ...Object.keys(parseObj(r.original_values))]),
      fields: rec.fields, rfid: rec.rfid,
    };
  });
}

/**
 * Working time between two days (YYYY-MM-DD, library time; either may be empty = no limit).
 * Added up from the activity segments, so a shift still running counts up to now.
 */
export async function workTime(code, { from, to } = {}) {
  const where = ['operator_code = ?'];
  const params = [code];
  if (from) { where.push('work_date >= ?'); params.push(from); }
  if (to) { where.push('work_date <= ?'); params.push(to); }
  // The database is remote (each query is a round trip), so: days and their segments in one query,
  // and the three queries at the same time
  const [[rows], [[op]], project] = await Promise.all([
    db().query(
      `SELECT a.id, a.login_at, a.logout_at, a.late_minutes, s.kind, s.started_at, s.ended_at
       FROM attendance_days a LEFT JOIN activity_segments s ON s.attendance_id = a.id
       WHERE ${where.map((w) => `a.${w}`).join(' AND ')} AND a.status = 'present' ORDER BY a.work_date, s.started_at`, params),
    db().query('SELECT daily_target FROM operators WHERE user_code = ?', [code]),
    getProject(),
  ]);
  const byDay = new Map();
  for (const r of rows) {
    if (!byDay.has(r.id)) byDay.set(r.id, { ...r, segs: [] });
    if (r.kind) byDay.get(r.id).segs.push(r);
  }
  const days = [...byDay.values()];
  const t = { entering: 0, break: 0 };
  let worked = 0;
  for (const d of days) {
    const x = totals(d.segs);
    t.entering += x.entering; t.break += x.break;
    if (x.entering > 0 || d.login_at) worked += 1;
  }
  const late = days.filter((d) => d.late_minutes > 0);
  const one = days.length === 1 ? days[0] : null;
  return {
    entering: dur(t.entering), breakMin: Math.round(t.break / 60),
    breakText: dur(t.break),
    days: worked, lateDays: late.length, lateMinutes: late.reduce((a, d) => a + d.late_minutes, 0),
    // One day: when they logged in (and out)
    loginTime: one?.login_at ? timeLabel(one.login_at) : '', logoutTime: one?.logout_at ? timeLabel(one.logout_at) : '',
    lateToday: one?.late_minutes || 0,
    dailyTarget: op?.daily_target || project.targets.daily,
  };
}

/**
 * My attendance: one line per day between `from` and `to` (default: this month up to today),
 * from the project start. Days with no login are "absent", unless they are days off.
 */
export async function myAttendance(code, { from, to } = {}) {
  const project = await getProject();
  const today = localDate();
  let end = to && to < today ? to : today;
  let start = from || `${today.slice(0, 8)}01`;
  if (project.startDate && start < project.startDate) start = project.startDate;
  if (end < start) return { from: start, to: end, days: [], summary: { present: 0, late: 0, absent: 0, off: 0, leave: 0, entering: dur(0), lateMinutes: 0 } };
  const [[rows], [books]] = await Promise.all([
    db().query(
      `SELECT a.id, a.work_date, a.login_at, a.logout_at, a.late_minutes, a.left_early, a.status, s.kind, s.started_at, s.ended_at
       FROM attendance_days a LEFT JOIN activity_segments s ON s.attendance_id = a.id
       WHERE a.operator_code = ? AND a.work_date BETWEEN ? AND ? ORDER BY a.work_date, s.started_at`, [code, start, end]),
    db().query(
      `SELECT ${sqlLocalDate('created_at')} d, COUNT(*) n FROM books
       WHERE operator_id = ? AND created_at >= ? AND created_at < ? GROUP BY d`,
      [code, `${addDays(start, -1)} 00:00:00`, `${addDays(end, 2)} 00:00:00`]),
  ]);
  const byDay = new Map();
  for (const r of rows) {
    if (!byDay.has(r.work_date)) byDay.set(r.work_date, { ...r, segs: [] });
    if (r.kind) byDay.get(r.work_date).segs.push(r);
  }
  const saved = Object.fromEntries(books.map((b) => [String(b.d instanceof Date ? b.d.toISOString().slice(0, 10) : b.d).slice(0, 10), Number(b.n)]));
  const sum = { present: 0, late: 0, absent: 0, off: 0, leave: 0, entering: 0, overtime: 0, lateMinutes: 0 };
  const days = [];
  for (let d = end, i = 0; d >= start && i < 400; d = addDays(d, -1), i++) {
    const a = byDay.get(d);
    const wd = weekdayOf(d);
    const dayOff = !isWorkDay(project, d);
    let status;
    if (a && a.status !== 'present') status = a.status; // leave / holiday / absent marked by the admin
    else if (a && a.login_at) status = a.late_minutes > 0 ? 'late' : 'present';
    else if (dayOff) status = 'off';
    else status = d === today ? 'not_yet' : 'absent';
    const t = a ? totals(a.segs) : { entering: 0, break: 0, idle: 0 };
    const ot = a?.login_at ? overtimeOf(a.segs, project, d) : 0; // after the shift end, or all of a day off
    if (status === 'present' || status === 'late') { sum.present += 1; sum.entering += t.entering; sum.overtime += ot; }
    if (status === 'late') { sum.late += 1; sum.lateMinutes += a.late_minutes; }
    if (status === 'absent') sum.absent += 1;
    if (status === 'off' || status === 'holiday') sum.off += 1;
    if (status === 'leave') sum.leave += 1;
    days.push({
      date: d, weekday: wd, status,
      login: a?.login_at ? timeLabel(a.login_at) : '', logout: a?.logout_at ? timeLabel(a.logout_at) : '',
      onShift: !!(a?.login_at && !a.logout_at && d === today),
      lateMinutes: a?.late_minutes || 0, leftEarly: !!a?.left_early, earlyMinutes: earlyMinutes(project, a ? { ...a, work_date: d } : null),
      entering: a?.login_at ? dur(t.entering) : '', overtime: ot >= 60 ? dur(ot) : '', breakMin: Math.round(t.break / 60),
      // Time logged in (from the shift start) = working + break. Made from the rounded minutes shown, so
      // "working 9 min + break 1 min" always reads as "10 min logged in" (not 9 from rounding the total)
      inOffice: a?.login_at ? dur(Math.round(t.entering / 60) * 60 + Math.round(t.break / 60) * 60) : '',
      saved: saved[d] || 0,
      // Each break that day with its times
      breaks: a?.login_at ? breakList(a.segs) : [],
    });
  }
  return {
    from: start, to: end, days, summary: { ...sum, entering: dur(sum.entering), overtime: sum.overtime >= 60 ? dur(sum.overtime) : '' },
    // For "late by …": late is counted from the shift start
    shiftStart: project.shift ? decLabel(project.shift.startDec) : '',
  };
}

export function registerOperatorRoutes(app, { wrap }) {
  app.get('/api/operator/:id/worktime', wrap(async (req, res) => {
    const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
    const from = day(req.query.from); const to = day(req.query.to);
    if (from && to && to < from) return res.status(400).json({ error: 'The "to" date is before the "from" date.' });
    res.json(await workTime(req.params.id, { from, to }));
  }));
  app.get('/api/operator/:id/attendance', wrap(async (req, res) => {
    const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
    const from = day(req.query.from); const to = day(req.query.to);
    if (from && to && to < from) return res.status(400).json({ error: 'The "to" date is before the "from" date.' });
    res.json(await myAttendance(req.params.id, { from, to }));
  }));
  app.get('/api/login-info', wrap(async (_req, res) => res.json(await loginInfo())));
  app.get('/api/operator/:id/myday', wrap(async (req, res) => {
    await ensureShiftToday(req.user, await getProject());
    res.json(await myDay(req.params.id));
  }));
  app.get('/api/operator/:id/sentback', wrap(async (req, res) => res.json(await sentBackList(req.params.id))));
  // body.onBreak: true = start a break, false = end it (missing = switch)
  // A login still open after midnight starts the new day first (as My day does), so the break does not fail
  app.post('/api/operator/:id/break', wrap(async (req, res) => {
    await ensureShiftToday(req.user, await getProject());
    res.json(await toggleBreak(req.params.id, req.body?.onBreak));
  }));
  // Heartbeat from the operator screen: seconds since the last key press or mouse move (last sign of work)
  app.post('/api/operator/:id/activity', wrap(async (req, res) => {
    noteReader(req.params.id, req.body?.reader); // RFID reader on the operator's PC, for the Live floor
    res.json(await recordActivity(req.params.id, req.body?.idleSeconds));
  }));
  app.get('/api/operator/:id/earned-today', wrap(async (req, res) => res.json(await earnedToday(req.params.id))));
  app.post('/api/operator/:id/end-shift', wrap(async (req, res) => {
    await endShift(req.params.id, await getProject(), req.body?.note);
    // The login ends here too, so the screen goes straight to the login page (no second call to /auth/logout,
    // which would end the shift a second time)
    await endSession(req.token);
    res.json({ ok: true, logout: timeLabel(new Date()) });
  }));
  // "Ask a question" on a sent-back record: an alert for the admins
  app.post('/api/operator/:id/sentback/:key/question', wrap(async (req, res) => {
    const text = String(req.body?.text || '').trim().slice(0, 400);
    if (!text) return res.status(400).json({ error: 'Type your question.' });
    const [[b]] = await db().query('SELECT accession, title FROM books WHERE id = ? AND operator_id = ?', [Number(req.params.key), req.params.id]);
    if (!b) return res.status(404).json({ error: 'Record not found.' });
    await db().query("INSERT INTO alerts (alert_type, operator_code, message, severity) VALUES ('sent_back', ?, ?, 'info')",
      [req.params.id, `${req.user.name} asks about ${b.accession || 'a record without accession'} (${b.title || 'untitled'}): ${text}`]);
    res.json({ ok: true });
  }));
}
