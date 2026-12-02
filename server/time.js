// Dates and times. The database stores UTC; screens show the library's local time.
// APP_TIMEZONE (default Asia/Kolkata) and APP_TZ_OFFSET (default +05:30) can be set in server/.env.
export const TZ = process.env.APP_TIMEZONE || 'Asia/Kolkata';
export const TZ_OFFSET = process.env.APP_TZ_OFFSET || '+05:30';
if (!/^[+-]\d{2}:\d{2}$/.test(TZ_OFFSET)) throw new Error('APP_TZ_OFFSET must look like +05:30');

const parts = (d) => Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
}).formatToParts(new Date(d)).map((p) => [p.type, p.value]));

/** "2026-11-18" in local time */
export const localDate = (d = new Date()) => { const p = parts(d); return `${p.year}-${p.month}-${p.day}`; };
/** 9.75 for 9:45 am local time */
export const hourDec = (d = new Date()) => { const p = parts(d); return Number(p.hour) + Number(p.minute) / 60 + Number(p.second) / 3600; };
/** "9:48 am" */
export const timeLabel = (d) => (d ? new Date(d).toLocaleTimeString('en-IN', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).toLowerCase() : '');
/** "Wednesday 18 November" */
export const dayLabel = (d) => new Date(d).toLocaleDateString('en-IN', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });
/** "Wed 18 Nov" */
export const shortDay = (d) => new Date(d).toLocaleDateString('en-IN', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short' });
/** "18 Nov" */
export const dayMonth = (d) => new Date(d).toLocaleDateString('en-IN', { timeZone: TZ, day: 'numeric', month: 'short' });
/** "Wed 18 Nov 2026 · 3:40 pm" */
export const nowLabel = (d = new Date()) => `${new Date(d).toLocaleDateString('en-IN', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })} · ${timeLabel(d)}`;

/** A local date + "HH:MM[:SS]" -> a JS Date (UTC instant) */
export const localToDate = (date, time) => new Date(`${date}T${String(time).slice(0, 8).padEnd(8, ':00').slice(0, 8)}${TZ_OFFSET}`);
/** "09:30:00" -> 9.5 */
export const timeToDec = (t) => { const [h, m = 0] = String(t || '0').split(':').map(Number); return h + m / 60; };
/** 9.5 -> "9:30 am" */
export const decLabel = (h) => {
  const hh = Math.floor(h); const mm = Math.round((h - hh) * 60);
  const ap = hh >= 12 ? 'pm' : 'am'; const h12 = ((hh + 11) % 12) + 1;
  return `${h12}:${String(mm).padStart(2, '0')} ${ap}`;
};
/** 3725 -> "1 h 02 m" */
export const dur = (sec) => { const m = Math.max(0, Math.round((sec || 0) / 60)); return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} m`; };

export const addDays = (date, n) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
export const weekdayOf = (date) => new Date(`${date}T00:00:00Z`).toUTCString().slice(0, 3); // Mon, Tue ...
/** SQL expression: a UTC DATETIME column as a local date */
export const sqlLocalDate = (col) => `DATE(CONVERT_TZ(${col}, '+00:00', '${TZ_OFFSET}'))`;
export const sqlLocalHour = (col) => `HOUR(CONVERT_TZ(${col}, '+00:00', '${TZ_OFFSET}'))`;
