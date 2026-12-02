import { Fragment, useState } from 'react';
import { useApi } from '../../api.js';
import { Topbar } from '../../components/AdminLayout.jsx';
import { Card, Loading, Pill, Stat } from '../../components/ui.jsx';

const level = (h) => (h >= 6 ? 'h3' : h >= 4.5 ? 'h2' : 'h1');
const ampm = (h) => `${((h + 11) % 12) + 1} ${h >= 12 ? 'pm' : 'am'}`;

/** How a day is counted, in the order it happens. Colours match the timeline. */
function HowCounted({ idleMinutes }) {
  const steps = [
    { cls: 'start', t: 'Login', s: 'after "late after" it is a late start. Time before the shift start is not counted' },
    { cls: 'e', t: 'Working', s: 'logged in and using the keyboard or mouse. Only this is working hours; after the shift end (or on a day off) it is overtime' },
    { cls: 'b', t: 'Break', s: 'the lunch time (by itself), or "Take a break"' },
    { cls: 'i', t: 'Auto break', s: `no keyboard or mouse for ${idleMinutes} min. Marked by the system, ends at the next key press` },
    { cls: 'start', t: 'Logout', s: 'End shift. If they forget, the day closes at their last activity' },
  ];
  return (
    <div className="how-counted">
      {steps.map((x, i) => (
        <Fragment key={x.t}>
          {i > 0 && <span className="arrow" aria-hidden="true">→</span>}
          <div className="step">
            <div className="t"><i className={`sw ${x.cls}`} />{x.t}</div>
            <div className="s">{x.s}</div>
          </div>
        </Fragment>
      ))}
    </div>
  );
}

export default function Attendance() {
  const [date, setDate] = useState('');
  const [open, setOpen] = useState(null); // operator id whose blocks are shown
  const { data, error } = useApi(`/admin/attendance${date ? `?date=${date}` : ''}`);
  const go = (d) => { setOpen(null); setDate(d || ''); };
  const picker = (
    <div className="row small" style={{ marginLeft: 16, gap: 6 }}>
      <button className="btn btn-sm" disabled={!data} onClick={() => go(data.prev)} aria-label="Previous day">‹</button>
      <input type="date" className="date-input" max={data?.live ? data.date : undefined} value={date || data?.date || ''} onChange={(e) => go(e.target.value)} />
      <button className="btn btn-sm" disabled={!data || data.live} onClick={() => go(data.next)} aria-label="Next day">›</button>
      {date && !data?.live && <button className="btn btn-sm" onClick={() => go('')}>Today</button>}
    </div>
  );
  if (!data) return <><Topbar title="Attendance">{picker}</Topbar><Loading error={error} /></>;
  const s = data.stats;
  const { start: START, end: END } = data.axis;
  const pos = (h) => Math.max(0, Math.min(100, ((h - START) / (END - START)) * 100));
  const TICKS = [];
  for (let h = data.axis.first; h <= data.axis.last; h++) TICKS.push(h);

  return (
    <>
      <Topbar title="Attendance">{picker}</Topbar>
      <div className="page">
        <Card title="How time is counted" right={data.shiftLabel}>
          <HowCounted idleMinutes={data.idleMinutes} />
        </Card>

        <div className="grid g4">
          <Stat label={data.live ? 'Present today' : 'Present'} value={s.present} sub={s.presentNote} />
          <Stat label="Late start" value={s.late} tone={s.late ? 'amber' : ''} sub={s.lateNote} />
          <Stat label="Working hours, whole team" value={s.work} sub={s.workNote} />
          <Stat label="Break + auto break" value={s.breaks} sub={s.breaksNote} />
        </div>

        <Card
          title={`${data.live ? 'Today' : data.dateLabel}${data.workDay ? '' : ' · day off'}`}
          right={<span className="legend"><span><i className="sw e" /> Working</span><span><i className="sw b" /> Break</span><span><i className="sw i" /> Auto break</span><span>Click a person for the times</span></span>}
        >
          <div style={{ overflowX: 'auto' }}>
            <table className="table att-table">
              <thead>
                <tr>
                  <th>Operator</th><th>Now</th><th>Login</th><th>Logout</th>
                  <th className="r">Working</th><th className="r" title="Working time after the shift end, or on a day off">Overtime</th><th className="r">Break</th><th className="r">Auto break</th>
                  <th style={{ minWidth: 300 }}>
                    <div className="tl-axis">{TICKS.map((h, i) => <span key={h} style={{ left: `${pos(h)}%` }}>{i === 0 || h === 12 ? ampm(h) : ((h + 11) % 12) + 1}</span>)}</div>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.people.length === 0 && <tr><td colSpan={9} className="muted">No active operators. Add them under Operators.</td></tr>}
                {data.people.map((r) => (
                  <Fragment key={r.id}>
                    <tr className={`clickable ${open === r.id ? 'hl' : ''}`} onClick={() => setOpen(open === r.id ? null : r.id)}>
                      <td><div className="bold" style={{ whiteSpace: 'nowrap' }}>{r.name}</div><div className="tiny muted">{r.basis}</div></td>
                      <td><Pill tone={r.status.tone}>{r.status.label}</Pill></td>
                      <td style={{ whiteSpace: 'nowrap' }}>{r.loginLate ? <span title={`${r.lateMin} min late`}><Pill tone="amber">{r.login}</Pill></span> : r.login}</td>
                      <td style={{ whiteSpace: 'nowrap' }} className={r.logout === 'still in' ? 'muted' : ''}>
                        {r.logoutEarly ? <span title="Left before the end of the shift"><Pill tone="amber">{r.logout}</Pill></span> : r.logout}
                        {r.autoClosed && <div className="tiny muted">no logout</div>}
                      </td>
                      <td className="r bold">{r.work}</td>
                      <td className={`r ${r.overtimeSec >= 60 ? 'bold' : 'muted'}`}>{r.overtime}</td>
                      <td className="r">{r.breaks}</td>
                      <td className="r">{r.autoBreak}</td>
                      <td>
                        <div className="tl-track att-track">
                          {r.segs.map(([a, b, t], i) => <div key={i} className={`tl-seg ${t}`} style={{ left: `${pos(a)}%`, width: `${Math.max(0.3, pos(b) - pos(a))}%` }} />)}
                          {data.nowAt != null && <div className="tl-now" style={{ left: `${pos(data.nowAt)}%` }} />}
                        </div>
                      </td>
                    </tr>
                    {open === r.id && (
                      <tr className="att-detail">
                        <td colSpan={9}>
                          {r.blocks.length === 0 ? <span className="muted small">{r.status.key === 'absent' ? 'Did not log in on this working day.' : 'No time recorded on this day.'}</span> : (
                            <div className="att-blocks">
                              {r.blocks.map((b, i) => (
                                <div key={i} className="blk"><i className={`sw ${b.kind}`} /><span className="when">{b.from} – {b.to}</span><b>{b.label}</b><span className="muted">{b.len}</span></div>
                              ))}
                            </div>
                          )}
                          <div className="tiny muted" style={{ marginTop: 8 }}>
                            In office {r.inOffice} = working {r.work} + break {r.breaks} + auto break {r.autoBreak}.
                            {r.overtimeSec >= 60 ? ` Of the working time, ${r.overtime} is overtime.` : ''}
                            {r.lateMin ? ` Started ${r.lateMin} min late.` : ''}{r.note ? ` Note: ${r.note}` : ''}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </Card>

        <Card title="Working hours, day by day" right={<span className="legend"><span>Under 4.5 h <i className="hcal h1" style={{ width: 10, height: 8 }} /> <i className="hcal h2" style={{ width: 10, height: 8 }} /> <i className="hcal h3" style={{ width: 10, height: 8 }} /> 6 h or more</span><span><i style={{ display: 'inline-block', width: 12, height: 3, background: 'var(--break)', verticalAlign: 'middle', marginRight: 4 }} />late start · grey = day off</span></span>}>
          <div style={{ overflowX: 'auto' }}>
            <table className="table" style={{ minWidth: 760 }}>
              <thead>
                <tr>
                  <th>Operator</th>
                  {data.days.map((d) => <th key={d.n} className="center" style={{ padding: '7px 1px' }} title={`Project day ${d.n} · ${d.date}`}>{d.n}</th>)}
                  <th className="r">Days</th><th className="r">Total</th><th className="r">Average</th><th className="r">Late</th>
                </tr>
              </thead>
              <tbody>
                {data.grid.map((r) => (
                  <tr key={r.name}>
                    <td className="bold" style={{ whiteSpace: 'nowrap' }}>{r.name}</td>
                    {r.hours.map((h, i) => (
                      <td key={i} className="center" style={{ padding: '8px 1px', cursor: 'pointer' }} onClick={() => go(data.days[i].date)} title={`Open ${data.days[i].date}`}>
                        {h == null ? <span className={`hcal ${data.days[i].off ? 'sun' : ''}`} /> : <span className={`hcal ${level(h)} ${r.late.includes(data.days[i].n) ? 'late' : ''}`}>{h.toFixed(1)}</span>}
                      </td>
                    ))}
                    <td className="r">{r.daysPresent}</td>
                    <td className="r bold" style={{ whiteSpace: 'nowrap' }}>{r.total}</td>
                    <td className="r" style={{ whiteSpace: 'nowrap' }}>{r.avg}</td>
                    <td className="r">{r.late.length}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="tiny muted" style={{ marginTop: 8 }}>Number in each box = working hours that day (break and auto break not included). Click a box to open that day.</div>
        </Card>
      </div>
    </>
  );
}
