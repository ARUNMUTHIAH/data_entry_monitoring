// Project, shift times, targets and attendance (login, breaks, end of shift), all from MySQL.
import { db } from './db.js';
import { localDate, localToDate, timeToDec, daysBetween, addDays, weekdayOf, timeLabel, TZ_OFFSET, dur } from './time.js';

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
  // Break allowance in minutes ("30+15" from before lunch was removed: the parts are added up)
  const breakAllow = String(s.break || '45').split('+').reduce((n, x) => n + num(x), 0);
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
      breakMinutes: shift.break_minutes,
      startDec: timeToDec(shift.start_time), endDec: timeToDec(shift.end_time), workDays: String(shift.work_days || '').split(',').filter(Boolean),
    } : null,
    targets: {
      daily: num(s.daily, 0), rft: num(s.rft, 95), hourly: num(s.hourly, 0),
      breakMin: breakAllow,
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
   - Breaks (lunch too) are taken by the operator with "Take a break" and ended with "End break". Nothing is a break by itself.
   - End: logging out before the end is "left early"; working time after the end is overtime.
   On a day off: no late, no left early, and all working time is overtime.
   Days from before this change may hold "lunch" and "idle" (auto break) time: both are counted as break. */

/** True when `date` (YYYY-MM-DD) is a working day of the shift (no shift set: every day). */
export function isWorkDay(project, date) {
  const days = project?.shift?.workDays || [];
  return !project?.shift || !days.length || days.includes(weekdayOf(date));
}

/** The shift times of a day as instants, or null on a day off / with no shift. */
export function shiftTimes(project, date) {
  const sh = project?.shift;
  if (!sh || !isWorkDay(project, date)) return null;
  return { start: localToDate(date, sh.start), end: localToDate(date, sh.end) };
}

/** What working time is at `at` by the shift: away (before the start) or entering. */
function scheduledKind(project, date, at = new Date()) {
  const t = shiftTimes(project, date);
  if (!t) return 'entering';
  if (at < t.start) return 'away';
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
       break_seconds    = (SELECT COALESCE(SUM(TIMESTAMPDIFF(SECOND, started_at, COALESCE(ended_at, UTC_TIMESTAMP()))), 0) FROM activity_segments WHERE attendance_id = a.id AND kind IN ('break','lunch','idle'))
     WHERE a.id = ?`, [attId]);
}

/* ---------------- Idle time ----------------
   Idle = working time (logged in, not on a break) with no keyboard or mouse use for IDLE_AFTER_MIN minutes or more.
   The whole quiet stretch counts. It is added to attendance_days.idle_seconds when the stretch ends (the screen is
   used again, or the operator logs out); a stretch still going on is added live by idleNowSql / idleNow.
   Login and "Take a break" / "End break" set last_active_at to now, so a stretch never spans a logout or a break.
   Idle time is part of the working time (it is not taken off): it shows how much of it the screen was not used. */
export const IDLE_AFTER_MIN = 5;
const IDLE_AFTER_MS = IDLE_AFTER_MIN * 60 * 1000;

/** Seconds of a quiet stretch from `from` to `to` that count as idle (0 when shorter than the limit). */
const idleGap = (from, to) => {
  if (!from || !to) return 0;
  const ms = new Date(to).getTime() - new Date(from).getTime();
  return ms >= IDLE_AFTER_MS ? Math.round(ms / 1000) : 0;
};

/** SQL for the idle seconds of attendance_days row `a`, including a quiet stretch still going on now. */
export const idleNowSql = (a = 'a') => `(${a}.idle_seconds + CASE WHEN ${a}.logout_at IS NULL AND ${a}.last_active_at IS NOT NULL
    AND ${a}.last_active_at <= UTC_TIMESTAMP() - INTERVAL ${IDLE_AFTER_MIN} MINUTE
    AND EXISTS (SELECT 1 FROM activity_segments ix WHERE ix.attendance_id = ${a}.id AND ix.ended_at IS NULL AND ix.kind = 'entering')
    THEN TIMESTAMPDIFF(SECOND, ${a}.last_active_at, UTC_TIMESTAMP()) ELSE 0 END)`;

/** Idle seconds of a day row, with its open segment (if any), including a quiet stretch still going on now. */
export function idleNow(a, open) {
  if (!a) return 0;
  const live = !a.logout_at && open?.kind === 'entering' ? idleGap(a.last_active_at, new Date()) : 0;
  return Number(a.idle_seconds || 0) + live;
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
       ON DUPLICATE KEY UPDATE logout_at = NULL, left_early = 0, last_active_at = UTC_TIMESTAMP(),
         end_note = IF(end_note LIKE 'Logged out automatically%', NULL, end_note)`,
      [user.id, date, project.shift?.id || null, o?.computer_id || null, lateMin]);
    const [[a]] = await conn.query('SELECT id FROM attendance_days WHERE operator_code = ? AND work_date = ? FOR UPDATE', [user.id, date]);
    // Logging in starts working time (a break left open earlier is closed now). Before the shift start it is
    // "away" until the start.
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

/** 'break' when the operator is on a break right now, else null. Used to refuse work during a break. */
export async function breakNow(code) {
  const pool = db();
  const [[s]] = await pool.query(
    `SELECT s.kind FROM attendance_days a JOIN activity_segments s ON s.attendance_id = a.id AND s.ended_at IS NULL
     WHERE a.operator_code = ? AND a.work_date = ? AND a.logout_at IS NULL ORDER BY s.id DESC LIMIT 1`, [code, localDate()]);
  return s && s.kind === 'break' ? 'break' : null;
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
    // Before the shift start nothing counts yet
    const project = await getProject();
    const t = shiftTimes(project, localDate());
    if (open?.kind === 'away' && t) throw Object.assign(new Error(`Your shift starts at ${timeLabel(t.start)}. Working time starts then.`), { status: 409, code: 'BEFORE_SHIFT', expose: true });
    const onBreakNow = open?.kind === 'break';
    const toBreak = want === undefined || want === null ? !onBreakNow : !!want;
    // Already in the state asked for (e.g. a double click): nothing to change
    if (toBreak === onBreakNow && open) { await conn.commit(); return { onBreak: onBreakNow, since: open.started_at }; }
    // Taking a break after a quiet stretch while working: that stretch was idle
    if (toBreak && open?.kind === 'entering') {
      const [[r]] = await conn.query('SELECT last_active_at FROM attendance_days WHERE id = ?', [a.id]);
      const gap = idleGap(r?.last_active_at, new Date());
      if (gap) await conn.query('UPDATE attendance_days SET idle_seconds = idle_seconds + ? WHERE id = ?', [gap, a.id]);
    }
    await closeOpen(conn, a.id);
    // Back from a break: working time (or "away" before the shift start)
    const kind = toBreak ? 'break' : scheduledKind(project, localDate());
    await conn.query('INSERT INTO activity_segments (attendance_id, kind, started_at) VALUES (?, ?, UTC_TIMESTAMP())', [a.id, kind]);
    await conn.query('UPDATE attendance_days SET last_active_at = UTC_TIMESTAMP() WHERE id = ?', [a.id]);
    await conn.query('INSERT INTO operator_events (operator_code, event_type) VALUES (?, ?)', [code, toBreak ? 'break_start' : 'break_end']);
    await recompute(conn, a.id);
    await conn.commit();
    return { onBreak: toBreak, since: new Date(), state: kind };
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

/**
 * End of shift (or a logout): time stops, the logout time and the note are kept.
 * opts.atLastActivity: the time stops at the last sign of work, not now (auto logout after the screen was left idle).
 * opts.event: what is written to the operator's timeline (logout | idle_logout).
 */
export async function endShift(code, project, note = null, opts = {}) {
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    // The day still open (a shift that ran past midnight is still yesterday's row), else today's
    const [[a]] = await conn.query(
      'SELECT * FROM attendance_days WHERE operator_code = ? AND work_date <= ? ORDER BY logout_at IS NULL DESC, work_date DESC LIMIT 1 FOR UPDATE',
      [code, localDate()]);
    // Already ended (e.g. End shift, then the logout call): keep the first logout time, only add a note
    if (!a || a.logout_at) {
      if (a && note) await conn.query('UPDATE attendance_days SET end_note = ? WHERE id = ?', [String(note).slice(0, 500), a.id]);
      await conn.commit();
      return a?.id ?? null;
    }
    const date = String(a.work_date).slice(0, 10); // DATE columns come back as 'YYYY-MM-DD'
    // Logout time: now, or (auto logout when idle) the last sign of work, never before the login
    const now = new Date();
    let at = now;
    if (opts.atLastActivity) {
      const last = [a.last_active_at, a.login_at].filter(Boolean).map((d) => new Date(d).getTime());
      if (last.length) at = new Date(Math.min(now.getTime(), Math.max(...last)));
    } else {
      // Logging out after a quiet stretch while working: that stretch was idle
      const open = await openSegment(conn, a.id);
      const gap = open?.kind === 'entering' ? idleGap(a.last_active_at, at) : 0;
      if (gap) await conn.query('UPDATE attendance_days SET idle_seconds = idle_seconds + ? WHERE id = ?', [gap, a.id]);
    }
    await conn.query('UPDATE activity_segments SET ended_at = GREATEST(started_at, ?) WHERE attendance_id = ? AND ended_at IS NULL', [at, a.id]);
    const st = shiftTimes(project, date);
    const early = st ? at.getTime() < st.end.getTime() : false; // a day off has no end to leave early from
    await conn.query('UPDATE attendance_days SET logout_at = ?, left_early = ?, end_note = COALESCE(?, end_note) WHERE id = ?', [at, early ? 1 : 0, note ? String(note).slice(0, 500) : null, a.id]);
    await recompute(conn, a.id);
    const ev = opts.event === 'idle_logout' ? 'idle_logout' : 'logout';
    await conn.query('INSERT INTO operator_events (operator_code, event_type, detail, occurred_at) VALUES (?, ?, ?, ?)', [code, ev, note ? String(note).slice(0, 255) : null, at]);
    await conn.commit();
    return a.id;
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

/** Minutes before the shift end that a day was logged out (0 when not early, on a day off, or still in). */
export function earlyMinutes(project, a) {
  if (!a?.logout_at || !a.left_early) return 0;
  const st = shiftTimes(project, String(a.work_date).slice(0, 10));
  if (!st) return 0;
  return Math.max(0, Math.round((st.end.getTime() - new Date(a.logout_at).getTime()) / 60000));
}

/**
 * Each login and logout of some operators on some days, from their timeline (operator_events), in order:
 * { 'OP-05|2026-12-04': [{ in: Date, out: Date | null, how: 'logout' | 'idle_logout' | 'auto' | null }] }.
 * A day can have several (log out for lunch, log in again).
 */
export async function sessionsOf(codes, from, to) {
  if (!codes.length) return {};
  const [rows] = await db().query(
    `SELECT operator_code c, event_type t, occurred_at at, ${sqlDay('occurred_at')} d FROM operator_events
     WHERE operator_code IN (?) AND event_type IN ('login','logout','idle_logout') AND ${sqlDay('occurred_at')} BETWEEN ? AND ?
     ORDER BY occurred_at, id`, [codes, from, to]);
  const out = {};
  for (const r of rows) {
    const k = `${r.c}|${String(r.d instanceof Date ? r.d.toISOString() : r.d).slice(0, 10)}`;
    const list = (out[k] ||= []);
    const last = list[list.length - 1];
    if (r.t === 'login') {
      // Already in: a login within 2 minutes is the same sitting (e.g. a second tab). A later one means the
      // earlier login ended without a logout being recorded (browser closed, PC shut down): a new session starts
      // and the earlier one is shown with its logout unknown.
      if (last && !last.out) {
        if (new Date(r.at) - last.in < 2 * 60 * 1000) continue;
        last.how = 'missing';
      }
      list.push({ in: new Date(r.at), out: null, how: null });
    } else if (last && !last.out) { last.out = new Date(r.at); last.how = r.t; }
  }
  return out;
}

/* ---------------- Activity ----------------
   The operator screen reports keyboard / mouse activity every 30 seconds (recordActivity). It is kept as the
   last sign of work, used to close a day that was never logged out. It does not make a break: breaks are only
   the ones the operator takes. */

/** Ends the open segment at `at` and starts `kind` there. A segment that would be empty just changes kind. */
async function switchTo(conn, attId, open, kind, at) {
  if (at <= new Date(open.started_at)) await conn.query('UPDATE activity_segments SET kind = ? WHERE id = ?', [kind, open.id]);
  else {
    await conn.query('UPDATE activity_segments SET ended_at = ? WHERE id = ?', [at, open.id]);
    await conn.query('INSERT INTO activity_segments (attendance_id, kind, started_at) VALUES (?, ?, ?)', [attId, kind, at]);
  }
}

/**
 * Heartbeat from the operator screen. idleSeconds = seconds since the last key press / mouse move there.
 * Returns { state: 'entering' | 'break' | 'out' }.
 */
export async function recordActivity(code, idleSeconds) {
  const idle = Math.max(0, Math.min(86400, Math.round(Number(idleSeconds) || 0)));
  const conn = await db().getConnection();
  try {
    await conn.beginTransaction();
    const [[a]] = await conn.query('SELECT id, logout_at, login_at, last_active_at FROM attendance_days WHERE operator_code = ? AND work_date = ? FOR UPDATE', [code, localDate()]);
    if (!a || a.logout_at) { await conn.commit(); return { state: 'out' }; }
    const open = await openSegment(conn, a.id);
    // Keep the newest of what is stored and what the screen reports (several open tabs: the most recent use wins)
    const prev = a.last_active_at || a.login_at;
    const reported = new Date(Date.now() - idle * 1000);
    const newest = prev && new Date(prev) > reported ? new Date(prev) : reported;
    // The screen was used again after a quiet stretch while working: that stretch was idle
    const gap = open?.kind === 'entering' ? idleGap(prev, newest) : 0;
    await conn.query('UPDATE attendance_days SET last_active_at = ?, idle_seconds = idle_seconds + ? WHERE id = ?', [newest, gap, a.id]);
    await recompute(conn, a.id);
    await conn.commit();
    return { state: open?.kind === 'break' ? 'break' : 'entering' };
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

const sqlDay = (col) => `DATE(CONVERT_TZ(${col}, '+00:00', '${TZ_OFFSET}'))`;

/** Runs every minute: working time at the shift start, and closing days left open overnight. */
export async function sweepAttendance() {
  const project = await getProject();
  const today = localDate();
  const pool = db();
  // An earlier day with no logout: logout = last activity of that day; the time after it is not counted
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
  // For everyone logged in today: "away" becomes working time at the shift start. A lunch or auto break still
  // open from before these were removed becomes working time now.
  const t = shiftTimes(project, today);
  {
    const [open] = await pool.query(
      `SELECT DISTINCT a.id FROM attendance_days a JOIN activity_segments s ON s.attendance_id = a.id AND s.ended_at IS NULL
       WHERE a.work_date = ? AND a.logout_at IS NULL AND s.kind IN ('away','entering','idle','lunch')`, [today]);
    const now = new Date();
    for (const { id } of open) {
      await each(id, async (conn, a) => {
        const seg = await openSegment(conn, a.id);
        if (!seg) return;
        const want = scheduledKind(project, today, now);
        if (seg.kind === 'lunch' || seg.kind === 'idle') {
          await switchTo(conn, a.id, seg, want, now);
        } else if (seg.kind === 'away' && want !== 'away') {
          await switchTo(conn, a.id, seg, 'entering', t ? t.start : now);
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
  const t = { entering: 0, break: 0 }; // working, break (older lunch and auto break time counts as break)
  for (const s of segs) {
    const sec = Math.max(0, ((s.ended_at ? new Date(s.ended_at) : new Date()) - new Date(s.started_at)) / 1000);
    if (s.kind === 'away') continue; // logged in before the shift start: not counted
    if (s.kind === 'entering') t.entering += sec; else t.break += sec;
  }
  return t;
}

/**
 * Every break in a day, in order, each with its start, end and length (older lunch and auto break time too).
 * Pieces of the same kind that touch are joined into one break. Breaks under 30 seconds are left out.
 */
const BREAK_KINDS = { break: 'Break', lunch: 'Break', idle: 'Break' };
export function breakList(segs = []) {
  const out = [];
  for (const s of segs) {
    if (!BREAK_KINDS[s.kind]) continue;
    const start = new Date(s.started_at);
    const end = s.ended_at ? new Date(s.ended_at) : null;
    const last = out[out.length - 1];
    if (last && last.end && Math.abs(start - last.end) < 5000) { last.end = end; continue; }
    out.push({ kind: 'break', start, end });
  }
  return out
    .map((b) => ({ ...b, sec: Math.max(0, ((b.end || new Date()) - b.start) / 1000) }))
    .filter((b) => b.sec >= 30)
    .map((b) => ({
      kind: 'break', code: 'b', label: 'Break',
      from: timeLabel(b.start), to: b.end ? timeLabel(b.end) : 'now', sec: Math.round(b.sec), len: b.sec < 3600 ? `${Math.max(1, Math.round(b.sec / 60))} min` : dur(b.sec), open: !b.end,
    }));
}

/** Working days of the project from the start date up to `until` (skipping days off). */
export function projectDays(project, until = localDate()) {
  const out = [];
  const end = until < project.startDate ? project.startDate : until;
  const off = new Set(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].filter((d) => project.shift && !project.shift.workDays.includes(d)));
  for (let d = project.startDate, i = 1; d <= end && i <= 400; d = addDays(d, 1), i++) out.push({ date: d, n: i, off: off.has(new Date(`${d}T00:00:00Z`).toUTCString().slice(0, 3)) });
  return out;
}
