// Project, shift times, targets and attendance (login, breaks, end of shift), all from MySQL.
import { db } from './db.js';
import { localDate, localToDate, timeToDec, daysBetween, addDays, weekdayOf, timeLabel, TZ_OFFSET } from './time.js';

const num = (v, d = 0) => { const n = parseFloat(String(v ?? '').replace(/[^0-9.]/g, '')); return Number.isFinite(n) ? n : d; };

/** Project row, shift row and targets in one object. */
export async function getProject(projectId = 1) {
  const pool = db();
  const [[[p]], [[shift]], [settings], [weights]] = await Promise.all([
    pool.query('SELECT * FROM projects WHERE id = ?', [projectId]),
    pool.query('SELECT * FROM shifts WHERE project_id = ? ORDER BY id LIMIT 1', [projectId]),
    pool.query('SELECT * FROM settings WHERE project_id = ? ORDER BY sort_order', [projectId]),
    pool.query('SELECT * FROM score_weights WHERE project_id = ?', [projectId]),
  ]);
  const s = Object.fromEntries(settings.map((r) => [r.setting_key, r.value]));
  const breakParts = String(s.break || '30+15').split('+').map((x) => num(x));
  const today = localDate();
  const start = p?.start_date || today;
  const day = Math.max(1, daysBetween(start, today) + 1);
  return {
    id: p?.id || projectId,
    name: p?.name || '', institute: p?.institute || '', contractor: p?.contractor_name || '',
    startDate: start, totalDays: p?.length_days || 0, totalBooks: p?.total_books || 0,
    rate: Number(p?.rate_per_record || 0), tdsPercent: Number(p?.tds_percent || 0),
    day, today,
    shift: shift ? {
      id: shift.id, start: shift.start_time, end: shift.end_time, lateAfter: shift.late_after,
      lunchStart: shift.lunch_start, lunchEnd: shift.lunch_end, breakMinutes: shift.break_minutes, idleMinutes: shift.idle_minutes,
      startDec: timeToDec(shift.start_time), endDec: timeToDec(shift.end_time), workDays: String(shift.work_days || '').split(',').filter(Boolean),
    } : null,
    targets: {
      daily: num(s.daily, 0), rft: num(s.rft, 95), hourly: num(s.hourly, 0),
      idle: num(s.idle, shift?.idle_minutes || 10), lunchMin: breakParts[0] || 0, breakMin: breakParts[1] ?? 0,
      fullDayHours: num(s.full_day_hours, 6), halfDayHours: num(s.half_day_hours, 3),
    },
    settingsRows: settings,
    weights: Object.fromEntries(weights.map((w) => [w.part_key, w.weight])),
    weightRows: weights,
  };
}

/** Counts used on many screens. */
export async function projectCounts(projectId = 1) {
  const [[c]] = await db().query(
    `SELECT COUNT(*) entered,
       SUM(status IN ('accepted','exported','loaded')) accepted,
       SUM(status = 'in_review') in_review,
       SUM(status = 'sent_back') sent_back,
       SUM(DATE(CONVERT_TZ(created_at, '+00:00', ?)) = ?) entered_today,
       SUM(DATE(CONVERT_TZ(created_at, '+00:00', ?)) = ? AND flag_count > 0) flagged_today
     FROM books WHERE project_id = ?`, [TZ_OFFSET, localDate(), TZ_OFFSET, localDate(), projectId]);
  return Object.fromEntries(Object.entries(c).map(([k, v]) => [k, Number(v || 0)]));
}

/* ---------------- Shift rules (Settings > Shift) ----------------
   On a working day:
   - Working time counts from the shift start: logging in earlier is "away" (not counted) until the start.
   - Late: a first login after "Late after" is late by the minutes from the shift start.
   - Lunch: the lunch time is a break by itself (kind "lunch"), whatever the operator is doing.
   - End: logging out before the end is "left early"; working time after the end is overtime.
   On a day off: no late, no left early, no lunch, and all working time is overtime. */

/** True when `date` (YYYY-MM-DD) is a working day of the shift (no shift set: every day). */
export function isWorkDay(project, date) {
  const days = project?.shift?.workDays || [];
  return !project?.shift || !days.length || days.includes(weekdayOf(date));
}

/** The shift times of a day as instants, or null on a day off / with no shift. */
export function shiftTimes(project, date) {
  const sh = project?.shift;
  if (!sh || !isWorkDay(project, date)) return null;
  const lunch = sh.lunchStart && sh.lunchEnd && sh.lunchEnd > sh.lunchStart;
  return {
    start: localToDate(date, sh.start), end: localToDate(date, sh.end),
    lunchStart: lunch ? localToDate(date, sh.lunchStart) : null, lunchEnd: lunch ? localToDate(date, sh.lunchEnd) : null,
  };
}

/** What working time is at `at` by the shift: away (before the start), lunch, or entering. */
function scheduledKind(project, date, at = new Date()) {
  const t = shiftTimes(project, date);
  if (!t) return 'entering';
  if (at < t.start) return 'away';
  if (t.lunchStart && at >= t.lunchStart && at < t.lunchEnd) return 'lunch';
  return 'entering';
}

/** Overtime in seconds: working time after the shift end, or all working time on a day off. */
export function overtimeOf(segs = [], project, date) {
  if (!project?.shift) return 0;
  const t = shiftTimes(project, date);
  const cut = t ? t.end.getTime() : -Infinity;
  let sec = 0;
  for (const s of segs) {
    if (s.kind !== 'entering') continue;
    const from = Math.max(new Date(s.started_at).getTime(), cut);
    const to = (s.ended_at ? new Date(s.ended_at) : new Date()).getTime();
    if (to > from) sec += (to - from) / 1000;
  }
  return sec;
}

/* ---------------- Attendance ---------------- */

async function openSegment(conn, attId) {
  const [[s]] = await conn.query('SELECT * FROM activity_segments WHERE attendance_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', [attId]);
  return s || null;
}
async function closeOpen(conn, attId) {
  await conn.query('UPDATE activity_segments SET ended_at = UTC_TIMESTAMP() WHERE attendance_id = ? AND ended_at IS NULL', [attId]);
}
/** Keeps the totals on attendance_days in step with the segments. */
async function recompute(conn, attId) {
  await conn.query(
    `UPDATE attendance_days a SET
       entering_seconds = (SELECT COALESCE(SUM(TIMESTAMPDIFF(SECOND, started_at, COALESCE(ended_at, UTC_TIMESTAMP()))), 0) FROM activity_segments WHERE attendance_id = a.id AND kind = 'entering'),
       break_seconds    = (SELECT COALESCE(SUM(TIMESTAMPDIFF(SECOND, started_at, COALESCE(ended_at, UTC_TIMESTAMP()))), 0) FROM activity_segments WHERE attendance_id = a.id AND kind IN ('break','lunch')),
       idle_seconds     = (SELECT COALESCE(SUM(TIMESTAMPDIFF(SECOND, started_at, COALESCE(ended_at, UTC_TIMESTAMP()))), 0) FROM activity_segments WHERE attendance_id = a.id AND kind = 'idle')
     WHERE a.id = ?`, [attId]);
}

export async function todayAttendance(code, date = localDate()) {
  const [[a]] = await db().query('SELECT * FROM attendance_days WHERE operator_code = ? AND work_date = ?', [code, date]);
  return a || null;
}

/** Operator logged in: the day starts (or carries on after a logout), and entering time starts. */
export async function startShift(user, project) {
  const date = localDate();
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    const [[o]] = await conn.query('SELECT computer_id FROM operators WHERE user_code = ?', [user.id]);
    let lateMin = 0;
    // Late only on a working day (a day off has no start time to be late for)
    if (shiftTimes(project, date)) {
      const lateAfter = localToDate(date, project.shift.lateAfter);
      const start = localToDate(date, project.shift.start);
      if (Date.now() > lateAfter.getTime()) lateMin = Math.round((Date.now() - start.getTime()) / 60000);
    }
    await conn.query(
      `INSERT INTO attendance_days (operator_code, work_date, shift_id, computer_id, login_at, last_active_at, late_minutes, status)
       VALUES (?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, 'present')
       ON DUPLICATE KEY UPDATE logout_at = NULL, left_early = 0, last_active_at = UTC_TIMESTAMP()`,
      [user.id, date, project.shift?.id || null, o?.computer_id || null, lateMin]);
    const [[a]] = await conn.query('SELECT id FROM attendance_days WHERE operator_code = ? AND work_date = ? FOR UPDATE', [user.id, date]);
    // Logging in starts working time (a break or auto break left open earlier is closed now). By the shift:
    // before the start it is "away" until the start, in the lunch time it is lunch until the lunch ends.
    const want = scheduledKind(project, date);
    const open = await openSegment(conn, a.id);
    if (open && open.kind !== want) await closeOpen(conn, a.id);
    if (!open || open.kind !== want) await conn.query('INSERT INTO activity_segments (attendance_id, kind, started_at) VALUES (?, ?, UTC_TIMESTAMP())', [a.id, want]);
    await conn.query("INSERT INTO operator_events (operator_code, event_type) VALUES (?, 'login')", [user.id]);
    await conn.commit();
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

/** Today's shift for a logged-in operator: started now if there is none yet (new day, same session). */
export async function ensureShiftToday(user, project) {
  const a = await todayAttendance(user.id);
  if (!a) await startShift(user, project);
}

/** Take a break / end the break. Returns { onBreak }. */
export async function toggleBreak(code, want) {
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    const [[a]] = await conn.query('SELECT id, logout_at FROM attendance_days WHERE operator_code = ? AND work_date = ? FOR UPDATE', [code, localDate()]);
    if (!a) throw Object.assign(new Error('Your shift has not started. Log in again.'), { status: 409, code: 'NO_SHIFT' });
    if (a.logout_at) throw Object.assign(new Error('Your shift has already ended. Log in again to start working.'), { status: 409, code: 'SHIFT_ENDED' });
    const open = await openSegment(conn, a.id);
    // The shift decides these: before the start nothing counts yet, and lunch time is already a break
    const t = shiftTimes(await getProject(), localDate());
    if (open?.kind === 'away' && t) throw Object.assign(new Error(`Your shift starts at ${timeLabel(t.start)}. Working time starts then.`), { status: 409, code: 'BEFORE_SHIFT', expose: true });
    if (open?.kind === 'lunch' && t?.lunchEnd) throw Object.assign(new Error(`It is lunch time until ${timeLabel(t.lunchEnd)}. It already counts as a break.`), { status: 409, code: 'LUNCH', expose: true });
    const onBreakNow = open?.kind === 'break';
    const toBreak = want === undefined || want === null ? !onBreakNow : !!want;
    // Already in the state asked for (e.g. a double click): nothing to change
    if (toBreak === onBreakNow && open) { await conn.commit(); return { onBreak: onBreakNow, since: open.started_at }; }
    await closeOpen(conn, a.id);
    await conn.query('INSERT INTO activity_segments (attendance_id, kind, started_at) VALUES (?, ?, UTC_TIMESTAMP())', [a.id, toBreak ? 'break' : 'entering']);
    await conn.query('UPDATE attendance_days SET last_active_at = UTC_TIMESTAMP() WHERE id = ?', [a.id]);
    await conn.query('INSERT INTO operator_events (operator_code, event_type) VALUES (?, ?)', [code, toBreak ? 'break_start' : 'break_end']);
    await recompute(conn, a.id);
    await conn.commit();
    return { onBreak: toBreak, since: new Date() };
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

/** End of shift (or a logout): time stops, the logout time and the note are kept. */
export async function endShift(code, project, note = null) {
  const date = localDate();
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    const [[a]] = await conn.query('SELECT * FROM attendance_days WHERE operator_code = ? AND work_date = ? FOR UPDATE', [code, date]);
    if (!a) { await conn.commit(); return null; }
    if (!a.logout_at) await syncIdle(conn, a, idleLimit(project));
    await closeOpen(conn, a.id);
    const st = shiftTimes(project, date);
    const early = st ? Date.now() < st.end.getTime() : false; // a day off has no end to leave early from
    await conn.query('UPDATE attendance_days SET logout_at = UTC_TIMESTAMP(), left_early = ?, end_note = COALESCE(?, end_note) WHERE id = ?', [early ? 1 : 0, note ? String(note).slice(0, 500) : null, a.id]);
    await recompute(conn, a.id);
    await conn.query("INSERT INTO operator_events (operator_code, event_type, detail) VALUES (?, 'logout', ?)", [code, note ? String(note).slice(0, 255) : null]);
    await conn.commit();
    return a.id;
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

/* ---------------- Automatic break (system idle) ----------------
   The operator screen reports keyboard / mouse activity every 30 seconds (recordActivity).
   No activity for the idle limit (Settings > "Auto break after no activity for") turns the time into an
   "idle" segment = auto break, starting at the last activity. The first key press or mouse move turns it
   back into working time. A sweep every minute does the same for screens that stopped reporting
   (browser closed, computer asleep) and closes days that were never logged out. */

/** Idle limit in seconds. */
export const idleLimit = (project) => Math.max(1, Number(project?.targets?.idle) || 10) * 60;

/** Ends the open segment at `at` and starts `kind` there. A segment that would be empty just changes kind. */
async function switchTo(conn, attId, open, kind, at) {
  if (at <= new Date(open.started_at)) await conn.query('UPDATE activity_segments SET kind = ? WHERE id = ?', [kind, open.id]);
  else {
    await conn.query('UPDATE activity_segments SET ended_at = ? WHERE id = ?', [at, open.id]);
    await conn.query('INSERT INTO activity_segments (attendance_id, kind, started_at) VALUES (?, ?, ?)', [attId, kind, at]);
  }
}

/**
 * Working <-> auto break, from the last activity of the day `a` (an attendance_days row, locked).
 * A manual break is left alone. Returns the kind of the open segment afterwards.
 */
async function syncIdle(conn, a, limitSec) {
  const open = await openSegment(conn, a.id);
  if (!open || !['entering', 'idle'].includes(open.kind)) return open?.kind || null;
  const [[{ now }]] = await conn.query('SELECT UTC_TIMESTAMP() now');
  const last = new Date(a.last_active_at || a.login_at || open.started_at);
  const quiet = (new Date(now) - last) / 1000;
  const at = new Date(Math.max(last.getTime(), new Date(open.started_at).getTime()));
  if (open.kind === 'entering' && quiet >= limitSec) {
    await switchTo(conn, a.id, open, 'idle', at);
    await conn.query("INSERT INTO operator_events (operator_code, event_type, occurred_at) VALUES (?, 'idle_start', ?)", [a.operator_code, at]);
    return 'idle';
  }
  if (open.kind === 'idle' && quiet < limitSec) {
    await switchTo(conn, a.id, open, 'entering', at);
    await conn.query("INSERT INTO operator_events (operator_code, event_type, occurred_at) VALUES (?, 'idle_end', ?)", [a.operator_code, at]);
    return 'entering';
  }
  return open.kind;
}

/**
 * Heartbeat from the operator screen. idleSeconds = seconds since the last key press / mouse move there.
 * Returns { state: 'entering' | 'idle' | 'break' | 'out', idleMinutes }.
 */
export async function recordActivity(code, idleSeconds, project) {
  const idle = Math.max(0, Math.min(86400, Math.round(Number(idleSeconds) || 0)));
  const limit = idleLimit(project);
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    const [[a0]] = await conn.query('SELECT id, logout_at FROM attendance_days WHERE operator_code = ? AND work_date = ? FOR UPDATE', [code, localDate()]);
    if (!a0 || a0.logout_at) { await conn.commit(); return { state: 'out', idleMinutes: limit / 60 }; }
    // Keep the newest of what is stored and what the screen reports
    await conn.query(
      'UPDATE attendance_days SET last_active_at = GREATEST(COALESCE(last_active_at, login_at, UTC_TIMESTAMP()), UTC_TIMESTAMP() - INTERVAL ? SECOND) WHERE id = ?',
      [idle, a0.id]);
    const [[a]] = await conn.query('SELECT * FROM attendance_days WHERE id = ?', [a0.id]);
    const kind = await syncIdle(conn, a, limit);
    await recompute(conn, a.id);
    await conn.commit();
    return { state: kind === 'idle' ? 'idle' : kind === 'break' || kind === 'lunch' ? 'break' : 'entering', idleMinutes: limit / 60 };
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

const sqlDay = (col) => `DATE(CONVERT_TZ(${col}, '+00:00', '${TZ_OFFSET}'))`;

/** Runs every minute: auto break for screens that went quiet, and closing days left open overnight. */
export async function sweepAttendance() {
  const project = await getProject();
  const limit = idleLimit(project);
  const today = localDate();
  const pool = db();
  // 1. Still logged in today and working, but no activity heard for the idle limit
  const [quiet] = await pool.query(
    `SELECT DISTINCT a.id FROM attendance_days a JOIN activity_segments s ON s.attendance_id = a.id AND s.ended_at IS NULL AND s.kind = 'entering'
     WHERE a.work_date = ? AND a.logout_at IS NULL AND COALESCE(a.last_active_at, a.login_at) < UTC_TIMESTAMP() - INTERVAL ? SECOND`, [today, limit]);
  // 2. An earlier day with no logout: logout = last activity of that day; the time after it is not counted
  const [stale] = await pool.query('SELECT id FROM attendance_days WHERE work_date < ? AND logout_at IS NULL AND login_at IS NOT NULL', [today]);
  const each = async (id, fn) => {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[a]] = await conn.query('SELECT * FROM attendance_days WHERE id = ? FOR UPDATE', [id]);
      if (a && !a.logout_at) await fn(conn, a);
      await conn.commit();
    } catch (e) { await conn.rollback(); console.error('Attendance sweep:', e.message); } finally { conn.release(); }
  };
  for (const { id } of quiet) await each(id, async (conn, a) => { await syncIdle(conn, a, limit); await recompute(conn, a.id); });
  // 3. Shift times, for everyone logged in today: "away" becomes working time at the shift start, working time
  //    becomes lunch at the lunch start, and lunch becomes working time again at the lunch end (each at the exact time)
  const t = shiftTimes(project, today);
  if (t) {
    const [open] = await pool.query(
      `SELECT DISTINCT a.id FROM attendance_days a JOIN activity_segments s ON s.attendance_id = a.id AND s.ended_at IS NULL
       WHERE a.work_date = ? AND a.logout_at IS NULL AND s.kind IN ('away','entering','idle','lunch')`, [today]);
    const now = new Date();
    for (const { id } of open) {
      await each(id, async (conn, a) => {
        const seg = await openSegment(conn, a.id);
        if (!seg) return;
        const want = scheduledKind(project, today, now);
        if (seg.kind === want || seg.kind === 'break') return;
        if (want === 'lunch' && (seg.kind === 'entering' || seg.kind === 'idle')) {
          await switchTo(conn, a.id, seg, 'lunch', t.lunchStart);
        } else if (seg.kind === 'away' && want !== 'away') {
          await switchTo(conn, a.id, seg, 'entering', t.start);
        } else if (seg.kind === 'lunch' && want !== 'lunch') {
          await switchTo(conn, a.id, seg, 'entering', t.lunchEnd);
        } else return;
        await recompute(conn, a.id);
      });
    }
  }
  for (const { id } of stale) {
    await each(id, async (conn, a) => {
      // Last sign of work: reported activity, else the last event of that day, else the login
      const [[ev]] = await conn.query(`SELECT MAX(occurred_at) t FROM operator_events WHERE operator_code = ? AND ${sqlDay('occurred_at')} = ?`, [a.operator_code, a.work_date]);
      const end = new Date(Math.max(...[a.last_active_at, ev?.t, a.login_at].filter(Boolean).map((d) => new Date(d).getTime())));
      await conn.query('UPDATE activity_segments SET ended_at = GREATEST(started_at, ?) WHERE attendance_id = ? AND ended_at IS NULL', [end, a.id]);
      const st = shiftTimes(project, a.work_date);
      const early = st ? end < st.end : false;
      await conn.query("UPDATE attendance_days SET logout_at = ?, left_early = ?, end_note = COALESCE(end_note, 'No logout. Closed automatically at the last activity.') WHERE id = ?", [end, early ? 1 : 0, a.id]);
      await recompute(conn, a.id);
    });
  }
}

/** Segments of some attendance days: { attendanceId: [{ kind, started_at, ended_at }] } */
export async function segmentsOf(attIds) {
  if (!attIds.length) return {};
  const [rows] = await db().query('SELECT attendance_id, kind, started_at, ended_at FROM activity_segments WHERE attendance_id IN (?) ORDER BY started_at', [attIds]);
  const out = {};
  for (const r of rows) (out[r.attendance_id] ||= []).push(r);
  return out;
}

/** Seconds of each kind in a list of segments, counting an open segment up to now. */
export function totals(segs = []) {
  const t = { entering: 0, break: 0, idle: 0 }; // working, "Take a break", auto break (system idle)
  for (const s of segs) {
    const sec = Math.max(0, ((s.ended_at ? new Date(s.ended_at) : new Date()) - new Date(s.started_at)) / 1000);
    if (s.kind === 'away') continue; // logged in before the shift start: not counted
    if (s.kind === 'entering') t.entering += sec; else if (s.kind === 'idle') t.idle += sec; else t.break += sec;
  }
  return t;
}

/** Working days of the project from the start date up to `until` (skipping days off). */
export function projectDays(project, until = localDate()) {
  const out = [];
  const end = until < project.startDate ? project.startDate : until;
  const off = new Set(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].filter((d) => project.shift && !project.shift.workDays.includes(d)));
  for (let d = project.startDate, i = 1; d <= end && i <= 400; d = addDays(d, 1), i++) out.push({ date: d, n: i, off: off.has(new Date(`${d}T00:00:00Z`).toUTCString().slice(0, 3)) });
  return out;
}
