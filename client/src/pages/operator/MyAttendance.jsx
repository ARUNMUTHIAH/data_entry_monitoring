import { Fragment, useEffect, useState } from 'react';
import { useApi, userId } from '../../api.js';
import { Card, Pill } from '../../components/ui.jsx';
import { Pager } from './MyRecords.jsx';
import BreakTimes from '../../components/BreakTimes.jsx';

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-11-19" -> "19 Nov 2026" */
const dayText = (s) => { const [y, m, d] = String(s || '').split('-'); return y && m && d ? `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}` : ''; };

/** Minutes as text: under an hour "45 min", else "1 h 04 m". */
const hm = (min) => { const m = Math.max(0, Math.round(min || 0)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} m`; };

function presets() {
  const now = new Date();
  const monday = new Date(now); monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
  return [
    ['This week', iso(monday), iso(now)],
    ['This month', iso(new Date(now.getFullYear(), now.getMonth(), 1)), iso(now)],
    ['Last month', iso(new Date(now.getFullYear(), now.getMonth() - 1, 1)), iso(new Date(now.getFullYear(), now.getMonth(), 0))],
    ['Last 90 days', iso(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 89)), iso(now)],
  ];
}

const STATUS = {
  present: ['On time', 'green'],
  late: ['Late', 'amber'],
  absent: ['Absent', 'red'],
  off: ['Day off', 'gray'],
  holiday: ['Holiday', 'gray'],
  leave: ['Leave', 'dark'],
  not_yet: ['Not logged in yet', 'gray'],
};

export default function MyAttendance() {
  const today = iso(new Date());
  const [range, setRange] = useState(() => { const [, from, to] = presets()[1]; return { from, to }; });
  const bad = range.from && range.to && range.to < range.from;
  const qs = new URLSearchParams(Object.entries(range).filter(([, v]) => v)).toString();
  const { data, error, loading, reload } = useApi(`/operator/${userId()}/attendance${!bad && qs ? `?${qs}` : ''}`);
  // Today's working time keeps growing while the shift runs
  const withToday = !range.to || range.to >= today;
  useEffect(() => {
    if (!withToday) return undefined;
    const t = setInterval(() => reload(), 60 * 1000);
    return () => clearInterval(t);
  }, [withToday, reload]);

  const [open, setOpen] = useState(null); // date whose break times are shown
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(25);
  useEffect(() => { setPage(1); }, [range.from, range.to, perPage]);
  const days = data?.days || [];
  const pages = Math.max(1, Math.ceil(days.length / perPage));
  const cur = Math.min(page, pages);
  const pageDays = days.slice((cur - 1) * perPage, cur * perPage);
  const s = data?.summary;
  const workingDays = s ? s.present + s.absent + s.leave : 0;

  return (
    <div className="op-page">
      <div>
        <div className="page-title">My attendance</div>
        <div className="small muted" style={{ marginTop: 3 }}>Your login and logout times, late days, breaks and working time, day by day. Newest first.</div>
      </div>

      <div className="card">
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <span className="small bold">Days between</span>
          <input type="date" className="date-input" value={range.from} max={range.to || today} onChange={(e) => setRange({ ...range, from: e.target.value })} aria-label="From date" />
          <span className="muted small">and</span>
          <input type="date" className="date-input" value={range.to} min={range.from || undefined} max={today} onChange={(e) => setRange({ ...range, to: e.target.value })} aria-label="To date" />
          <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
            {presets().map(([label, a, b]) => (
              <button key={label} className={`btn btn-sm ${range.from === a && range.to === b ? 'btn-primary' : ''}`} onClick={() => setRange({ from: a, to: b })}>{label}</button>
            ))}
          </div>
        </div>
        {bad && <div className="small" style={{ color: 'var(--red)', marginTop: 6 }}>The second date is before the first.</div>}
      </div>

      <div className={`grid stat-cards ${loading && data ? 'refreshing' : ''}`} style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))' }}>
        <div className="card">
          <div className="stat-label">Days present</div>
          <div className="stat-value">{s ? s.present : '…'}</div>
          <div className="stat-sub" style={{ marginTop: 8 }}>{s ? `of ${workingDays} working ${workingDays === 1 ? 'day' : 'days'}` : ''}</div>
        </div>
        <div className="card">
          <div className="stat-label">Late days</div>
          <div className="stat-value">{s ? s.late : '…'}</div>
          <div className="stat-sub" style={{ marginTop: 8 }}>{s ? (s.late ? `${hm(s.lateMinutes)} late in total` : 'Always on time') : ''}</div>
        </div>
        <div className="card">
          <div className="stat-label">Absent</div>
          <div className="stat-value">{s ? s.absent : '…'}</div>
          <div className="stat-sub" style={{ marginTop: 8 }}>{s ? `${s.leave} leave · ${s.off} ${s.off === 1 ? 'day' : 'days'} off` : ''}</div>
        </div>
        <div className="card">
          <div className="stat-label">Working time</div>
          <div className="stat-value">{s ? s.entering : '…'}</div>
          <div className="stat-sub" style={{ marginTop: 8 }}>{s?.overtime ? `of which overtime ${s.overtime} · ` : ''}Breaks not counted</div>
        </div>
      </div>

      <Card title={data ? `${dayText(data.from)} to ${dayText(data.to)}` : 'Attendance'}>
        {error && <div className="small muted">Could not load: {error}</div>}
        <div className="table-scroll"><table className="table">
          <thead><tr>
            <th>Date</th><th>Status</th><th>Logged in</th><th>Logged out</th>
            <th title="Time from login (or the shift start) to logout, or to now while on shift">Time logged in</th>
            <th title="Time logged in and not on a break">Working time</th>
            <th title="Time from 'Take a break' to 'End break'">Break</th>
            <th title="Working time after the shift end, or on a day off">Overtime</th>
            <th className="r">Copies saved</th>
          </tr></thead>
          <tbody>
            {pageDays.map((d) => {
              const [label, tone] = STATUS[d.status] || [d.status, 'gray'];
              const own = (d.breaks || []).filter((b) => b.kind === 'break').length;
              return (
                <Fragment key={d.date}>
                <tr className={d.login ? `clickable ${open === d.date ? 'hl' : ''}` : ''} onClick={d.login ? () => setOpen(open === d.date ? null : d.date) : undefined}
                  title={d.login ? 'Click to see your break times' : undefined}>
                  <td style={{ whiteSpace: 'nowrap' }}><b>{dayText(d.date)}</b> <span className="muted small">{d.weekday}{d.date === today ? ' · today' : ''}</span></td>
                  <td>
                    <Pill tone={tone}>{d.status === 'late' ? `Late by ${hm(d.lateMinutes)}` : label}</Pill>
                    {d.status === 'late' && data?.shiftStart && <div className="tiny muted" style={{ marginTop: 2 }}>shift starts {data.shiftStart}</div>}
                  </td>
                  <td>{d.login || <span className="muted">—</span>}</td>
                  <td>
                    {d.logout
                      ? <>{d.logout}{d.leftEarly && <span className="small" style={{ color: 'var(--red)' }}> · left early{d.earlyMinutes ? ` by ${d.earlyMinutes >= 60 ? `${Math.floor(d.earlyMinutes / 60)} h ${String(d.earlyMinutes % 60).padStart(2, '0')} m` : `${d.earlyMinutes} min`}` : ''}</span>}</>
                      : <span className="muted">{d.onShift ? 'Still on shift' : '—'}</span>}
                  </td>
                  <td>{d.inOffice || <span className="muted">—</span>}{d.onShift && <div className="tiny muted">until now</div>}</td>
                  <td className="bold">{d.entering || <span className="muted">—</span>}</td>
                  <td className="muted">{d.login ? hm(d.breakMin) : '—'}{own > 0 && <div className="tiny">{own} {own === 1 ? 'break' : 'breaks'}</div>}</td>
                  <td className={d.overtime ? 'bold' : 'muted'}>{d.overtime || '—'}</td>
                  <td className="r">{d.saved || <span className="muted">0</span>}</td>
                </tr>
                {open === d.date && (
                  <tr className="att-detail">
                    <td colSpan={9}><BreakTimes list={d.breaks} empty="You took no breaks on this day." /></td>
                  </tr>
                )}
                </Fragment>
              );
            })}
            {data && !days.length && <tr><td colSpan={9} className="muted">No days in these dates.</td></tr>}
          </tbody>
        </table></div>
        <div className="tiny muted" style={{ marginTop: 8, lineHeight: 1.5 }}>
          <b>Time logged in</b> = Working time + Break. <b>Late by</b> = how long after the shift start{data?.shiftStart ? ` (${data.shiftStart})` : ''} you logged in.
          Click a day to see when you took each break.
        </div>
        {days.length > 0 && <Pager page={cur} pages={pages} total={days.length} perPage={perPage} onPage={setPage} onPerPage={setPerPage} />}
      </Card>
    </div>
  );
}
