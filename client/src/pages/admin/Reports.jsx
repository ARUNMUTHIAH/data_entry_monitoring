import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useApi } from '../../api.js';
import { Topbar } from '../../components/AdminLayout.jsx';
import { DownloadLink, Loading } from '../../components/ui.jsx';
import { IconDownload } from '../../components/Icons.jsx';

/**
 * Reports: six simple tables, each answering one question, for a period.
 * Pick a report on the left, pick the period, read the table (with a total row), then download or print.
 */
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function presets() {
  const now = new Date();
  const monday = new Date(now); monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
  return [
    ['Today', iso(now), iso(now)],
    ['This week', iso(monday), iso(now)],
    ['This month', iso(new Date(now.getFullYear(), now.getMonth(), 1)), iso(now)],
    ['Last month', iso(new Date(now.getFullYear(), now.getMonth() - 1, 1)), iso(new Date(now.getFullYear(), now.getMonth(), 0))],
  ];
}

const hm = (sec) => { const m = Math.round((sec || 0) / 60); return m ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} m` : '—'; };
const money = (v) => `₹${Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
function show(c, v) {
  if (v === null || v === undefined || v === '') return c.type && c.type !== 'text' ? '—' : '';
  if (c.type === 'int') return Number(v).toLocaleString('en-IN');
  if (c.type === 'dec') return Number(v).toLocaleString('en-IN', { maximumFractionDigits: 1 });
  if (c.type === 'hours') return hm(v);
  if (c.type === 'money') return money(v);
  if (c.type === 'pct') return `${v}%`;
  return v;
}
const numeric = (c) => ['int', 'dec', 'hours', 'money', 'pct'].includes(c.type);
const tone = (c, v) => {
  if (c.type === 'pct' && c.good && v !== null && v !== undefined) return v >= c.good ? 'green' : 'red';
  if (c.warn && Number(v) > 0) return 'amber';
  return '';
};

export default function Reports() {
  const { data: list } = useApi('/admin/reports');
  const [kind, setKind] = useState(() => new URLSearchParams(window.location.search).get('r') || 'work');
  const [range, setRange] = useState({ from: '', to: '' });
  const qs = range.from && range.to ? `?from=${range.from}&to=${range.to}` : '';
  const { data, error, loading } = useApi(`/admin/reports/${kind}${qs}`);
  const pick = (k) => { setKind(k); window.history.replaceState(null, '', `?r=${k}`); };
  const from = range.from || data?.from || '';
  const to = range.to || data?.to || '';

  return (
    <>
      <Topbar title="Reports" />
      <div className="page rep-page">
        <div className="rep-layout">
          <nav className="rep-list no-print" aria-label="Reports">
            {(list?.reports || []).map((r) => (
              <button key={r.key} className={`rep-item ${kind === r.key ? 'on' : ''}`} onClick={() => pick(r.key)}>
                <b>{r.title}</b><span>{r.question}</span>
              </button>
            ))}
          </nav>

          <div className="rep-main">
            <div className="card rep-bar no-print">
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <b className="small">Period</b>
                {presets().map(([label, f, t]) => (
                  <button key={label} className={`btn btn-sm ${from === f && to === t ? 'btn-on' : ''}`} onClick={() => setRange({ from: f, to: t })}>{label}</button>
                ))}
                <input type="date" className="date-input" value={from} max={to} onChange={(e) => setRange({ from: e.target.value, to })} aria-label="From" />
                <span className="small muted">to</span>
                <input type="date" className="date-input" value={to} min={from} onChange={(e) => setRange({ from, to: e.target.value })} aria-label="To" />
              </div>
              <div className="row" style={{ gap: 6 }}>
                <DownloadLink className="btn btn-sm" url={`/api/admin/reports/${kind}/xlsx?from=${from}&to=${to}`} title="Excel workbook (.xlsx) with real numbers, totals and filters"><IconDownload size={13} /> Excel</DownloadLink>
                <DownloadLink className="btn btn-sm" url={`/api/admin/reports/${kind}/pdf?from=${from}&to=${to}`} title="PDF to print or share"><IconDownload size={13} /> PDF</DownloadLink>
                <button className="btn btn-sm" onClick={() => window.print()}>Print</button>
                <Link className="btn btn-sm" to="/admin/settings?tab=email" title="Email reports every day, week or month (Settings > Email reports)">Email…</Link>
              </div>
            </div>

            {!data ? <Loading error={error} /> : (
              <div className={`card rep-card ${loading ? 'rep-loading' : ''}`}>
                <div className="rep-head">
                  <div>
                    <h2>{data.title}</h2>
                    <div className="small muted">{data.question}</div>
                  </div>
                  <div className="r small">
                    <b>{data.periodLabel}</b>
                    <div className="tiny muted">{data.project} · made {data.generated}</div>
                  </div>
                </div>
                <div style={{ overflowX: 'auto' }}>
                  <table className="table rep-table">
                    <thead><tr>{data.columns.map((c) => <th key={c.key} className={numeric(c) ? 'r' : ''}>{c.label}</th>)}</tr></thead>
                    <tbody>
                      {data.rows.length === 0 && <tr><td colSpan={data.columns.length} className="muted">Nothing in this period.</td></tr>}
                      {data.rows.map((row, i) => (
                        <tr key={i} className={row._tone ? `rep-${row._tone}` : ''}>
                          {data.columns.map((c, j) => (
                            <td key={c.key} className={`${numeric(c) ? 'r' : ''} ${j === 0 ? 'bold' : ''} ${tone(c, row[c.key])}`}>{show(c, row[c.key])}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                    {data.rows.length > 0 && (
                      <tfoot><tr>{data.columns.map((c) => <td key={c.key} className={numeric(c) ? 'r' : ''}>{show(c, data.total[c.key])}</td>)}</tr></tfoot>
                    )}
                  </table>
                </div>
                <div className="rep-notes">
                  <b>How to read this</b>
                  <ul>{data.notes.map((x) => <li key={x}>{x}</li>)}</ul>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
