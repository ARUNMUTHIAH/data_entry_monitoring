import { useState } from 'react';
import { useApi } from '../../api.js';
import { Topbar } from '../../components/AdminLayout.jsx';
import { Loading, Pill } from '../../components/ui.jsx';

const toneFor = (met, total) => (met === total ? 'green' : met / total >= 2 / 3 ? 'amber' : 'red');

export default function HourlyOutput() {
  const [date, setDate] = useState('');
  const today = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
  // A day that has not come yet is refused here (the box also stops at today)
  const future = !!date && date > today;
  const { data, error } = useApi(`/admin/hourly${date && !future ? `?date=${date}` : ''}`);
  const picker = (
    <div className="row small" style={{ marginLeft: 16, gap: 6 }}>
      <input type="date" className="date-input" max={today} value={date || data?.days?.[0]?.date || ''} onChange={(e) => setDate(e.target.value)} aria-invalid={future} />
      {date && <button className="btn btn-sm" onClick={() => setDate('')}>Today</button>}
    </div>
  );
  if (future) return <><Topbar title="Hourly output">{picker}</Topbar><div className="page"><div className="card" role="alert" style={{ color: 'var(--red)' }}>That day has not come yet. Pick today or an earlier day.</div></div></>;
  if (!data) return <><Topbar title="Hourly output">{picker}</Topbar><Loading error={error} /></>;

  return (
    <>
      <Topbar title="Hourly output">{picker}</Topbar>
      <div className="page">
        <div className="legend">
          <span><i className="sw" style={{ background: 'var(--green)' }} />Met the hourly target</span>
          <span><i className="sw" style={{ background: 'var(--red)' }} />Below the target</span>
          <span><i className="sw" style={{ background: 'var(--green)', border: '2px solid #9fd7b9' }} />Hour still running</span>
          <span><i className="sw" style={{ background: '#f4f4f4', border: '1px dashed #ccc' }} />Not reached yet</span>
        </div>
        <div className="small muted" style={{ marginTop: -4 }}>{data.legendNote}</div>
        {data.days.map((d) => <DayGrid key={d.date} d={d} daily={data.dailyTarget} />)}
      </div>
    </>
  );
}

function DayGrid({ d, daily }) {
  if (!d.rows.length) {
    return <div className="card" style={{ padding: '14px 16px' }}><div style={{ fontSize: 15, fontWeight: 600 }}>{d.title}</div><div className="empty-note">No books entered on this day.</div></div>;
  }
  const n = d.hours.length;
  const done = d.live ? d.runningIndex : Math.min(n, Math.max(...d.rows.map((r) => r.values.length))); // finished hours
  const expAt = (i) => (d.live && i === d.runningIndex ? d.runningExpected : d.expected[i]);

  const rows = d.rows.map((r) => {
    const met = r.values.slice(0, done).filter((v, i) => v >= d.expected[i]).length;
    return { ...r, met, books: r.values.reduce((a, b) => a + b, 0) };
  });
  const teamValues = Array.from({ length: Math.max(...d.rows.map((r) => r.values.length)) }, (_, i) => d.rows.reduce((a, r) => a + (r.values[i] || 0), 0));
  const teamExp = (i) => expAt(i) * d.rows.length;
  const teamMet = teamValues.slice(0, done).filter((v, i) => v >= teamExp(i)).length;
  const totalBooks = rows.reduce((a, r) => a + r.books, 0);
  const metAll = rows.reduce((a, r) => a + r.met, 0);
  const possible = rows.length * done;

  const cell = (v, i, expected) => {
    if (v === undefined) return <div className="hcell pending">not yet</div>;
    const running = d.live && i === d.runningIndex;
    const cls = v >= expected ? 'met' : 'below';
    return <div className={`hcell ${cls} ${running ? 'running' : ''}`}>{v}{running && <small>so far</small>}</div>;
  };

  return (
    <div className="card" style={{ padding: '14px 16px 8px' }}>
      <div className="between" style={{ marginBottom: 6 }}>
        <div style={{ fontSize: 15, fontWeight: 600 }}>{d.title}</div>
        <div className="small" style={{ color: '#444' }}>
          {totalBooks} books{d.live ? ' so far' : ''} · <b>{metAll} of {possible}</b> {d.live ? 'finished ' : ''}operator-hours on target ({possible ? Math.round((metAll / possible) * 100) : 0}%)
        </div>
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table className="hgrid">
          <thead>
            <tr>
              <th style={{ width: 130 }}>Operator</th>
              {d.hours.map((h, i) => (
                <th key={h}>{d.live && i === d.runningIndex ? <><b style={{ color: '#111' }}>{h}</b><br /><span>{d.runningLabel}</span></> : h}</th>
              ))}
              <th className="right" style={{ textAlign: 'right' }}>Books</th>
              <th style={{ textAlign: 'right' }}>Hours on target</th>
            </tr>
          </thead>
          <tbody>
            <tr className="expected">
              <td>Expected per hour</td>
              {d.hours.map((h, i) => <td key={h}>{d.live && i === d.runningIndex ? `${d.runningExpected} by now` : d.expected[i]}</td>)}
              <td style={{ textAlign: 'right', fontWeight: 400 }} className="muted">{daily} a day</td>
              <td />
            </tr>
            {rows.map((r) => (
              <tr key={r.name}>
                <td className="opname">{r.name}</td>
                {d.hours.map((h, i) => <td key={h}>{cell(r.values[i], i, expAt(i))}</td>)}
                <td style={{ textAlign: 'right', fontSize: 16, fontWeight: 700 }}>{r.books}</td>
                <td style={{ textAlign: 'right' }}>{done ? <Pill tone={toneFor(r.met, done)}>{r.met} of {done}</Pill> : '—'}</td>
              </tr>
            ))}
            <tr>
              <td className="opname">Whole team<div className="tiny muted" style={{ fontWeight: 400 }}>{d.rows.length} operators</div></td>
              {d.hours.map((h, i) => <td key={h}>{cell(teamValues[i], i, teamExp(i))}</td>)}
              <td style={{ textAlign: 'right', fontSize: 18, fontWeight: 700 }}>{totalBooks}</td>
              <td style={{ textAlign: 'right' }}>{done ? <Pill tone={toneFor(teamMet, done)}>{teamMet} of {done}</Pill> : '—'}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
