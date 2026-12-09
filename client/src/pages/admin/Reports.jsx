import { useEffect, useState } from 'react';
import { useApi } from '../../api.js';
import { Topbar } from '../../components/AdminLayout.jsx';
import { DownloadLink, Loading } from '../../components/ui.jsx';
import { IconDownload } from '../../components/Icons.jsx';
import { Pager } from '../operator/MyRecords.jsx';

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
  const [op, setOp] = useState(() => new URLSearchParams(window.location.search).get('op') || ''); // one operator only
  const today = iso(new Date());
  // Wrong dates are refused here, before anything is asked of the server; the old table is not left on screen
  const dateProblem = range.from && range.to && range.to < range.from ? 'The second date is before the first. Pick a "to" date on or after the "from" date.'
    : (range.from && range.from > today) || (range.to && range.to > today) ? 'The period cannot be in the future. Pick today or earlier.'
      : range.from && range.to && (new Date(range.to) - new Date(range.from)) / 86400000 > 400 ? 'Choose a period of at most about a year.' : null;
  const perPerson = !!list?.reports?.find((r) => r.key === kind)?.perPerson;
  const opQ = perPerson && op ? op : '';
  const params = new URLSearchParams({ ...(range.from && range.to && !dateProblem ? { from: range.from, to: range.to } : {}), ...(opQ ? { op: opQ } : {}) }).toString();
  const { data, error, loading } = useApi(`/admin/reports/${kind}${params ? `?${params}` : ''}`);
  const keepUrl = (k, o) => window.history.replaceState(null, '', `?r=${k}${o ? `&op=${encodeURIComponent(o)}` : ''}`);
  const pick = (k) => { setKind(k); keepUrl(k, op); };
  const pickOp = (o) => { setOp(o); keepUrl(kind, o); };
  const from = range.from || data?.from || '';
  const to = range.to || data?.to || '';
  const dlQs = `from=${from}&to=${to}${opQ ? `&op=${encodeURIComponent(opQ)}` : ''}`;
  // Search and pages (on screen only; the downloads always hold the whole report)
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(25);
  useEffect(() => { setPage(1); }, [kind, params, q, perPage]);
  const allRows = data?.rows || [];
  const needle = q.trim().toLowerCase();
  const found = !needle || !data ? allRows
    : allRows.filter((row) => data.columns.some((c) => String(show(c, row[c.key]) ?? '').toLowerCase().includes(needle)));
  const pages = Math.max(1, Math.ceil(found.length / perPage));
  const cur = Math.min(page, pages);
  const shown = found.slice((cur - 1) * perPage, cur * perPage);
  // Nothing to download: no rows in the report, or still loading / a wrong date
  const noData = !!dateProblem || !data || loading || allRows.length === 0;
  const noDataTip = dateProblem ? 'Fix the dates first' : allRows.length === 0 ? 'Nothing to download: the report has no rows for this period' : undefined;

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
                <input type="date" className="date-input" value={from} max={to && to < today ? to : today} onChange={(e) => setRange({ from: e.target.value, to })} aria-label="From" aria-invalid={!!dateProblem} />
                <span className="small muted">to</span>
                <input type="date" className="date-input" value={to} min={from} max={today} onChange={(e) => setRange({ from, to: e.target.value })} aria-label="To" aria-invalid={!!dateProblem} />
                {perPerson && data?.people && (
                  <>
                    <b className="small" style={{ marginLeft: 8 }}>Operator</b>
                    <select className="date-input" value={opQ} onChange={(e) => pickOp(e.target.value)} aria-label="Operator">
                      <option value="">Everyone</option>
                      {data.people.map((o) => <option key={o.id} value={o.id}>{o.name}{o.disabled ? ' (disabled)' : ''}</option>)}
                    </select>
                  </>
                )}
              </div>
              <div className="row" style={{ gap: 6 }}>
                <DownloadLink className="btn btn-sm" url={`/api/admin/reports/${kind}/xlsx?${dlQs}`} disabled={noData} title={noDataTip || 'Excel workbook (.xlsx) with real numbers, totals and filters'}><IconDownload size={13} /> Excel</DownloadLink>
                <DownloadLink className="btn btn-sm" url={`/api/admin/reports/${kind}/pdf?${dlQs}`} disabled={noData} title={noDataTip || 'PDF to print or share'}><IconDownload size={13} /> PDF</DownloadLink>
              </div>
            </div>

            {dateProblem ? <div className="card" role="alert" style={{ color: 'var(--red)' }}>{dateProblem}</div>
              : error && data ? <div className="card" role="alert" style={{ color: 'var(--red)' }}>{error}</div>
              : !data ? <Loading error={error} /> : (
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
                {allRows.length > 0 && (
                  <div className="rep-tools no-print">
                    <input type="search" className="fb-input rep-search" placeholder="Search this report" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search this report" maxLength={100} />
                    {needle && <span className="small muted">{found.length} of {allRows.length} rows match</span>}
                  </div>
                )}
                <div style={{ overflowX: 'auto' }}>
                  <table className="table rep-table">
                    <thead><tr><th className="r rep-sno">S.No</th>{data.columns.map((c) => <th key={c.key} className={numeric(c) ? 'r' : ''}>{c.label}</th>)}</tr></thead>
                    <tbody>
                      {allRows.length === 0 && <tr><td colSpan={data.columns.length + 1} className="muted">Nothing in this period.</td></tr>}
                      {allRows.length > 0 && found.length === 0 && <tr><td colSpan={data.columns.length + 1} className="muted">No rows match "{q.trim()}".</td></tr>}
                      {shown.map((row, i) => (
                        <tr key={i} className={row._tone ? `rep-${row._tone}` : ''}>
                          <td className="r muted rep-sno">{(cur - 1) * perPage + i + 1}</td>
                          {data.columns.map((c, j) => (
                            <td key={c.key} className={`${numeric(c) ? 'r' : ''} ${j === 0 ? 'bold' : ''} ${tone(c, row[c.key])}`}>{show(c, row[c.key])}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                    {allRows.length > 0 && (
                      <tfoot><tr><td />{data.columns.map((c) => <td key={c.key} className={numeric(c) ? 'r' : ''}>{show(c, data.total[c.key])}</td>)}</tr></tfoot>
                    )}
                  </table>
                </div>
                {found.length > 0 && <div className="no-print"><Pager page={cur} pages={pages} total={found.length} perPage={perPage} onPage={setPage} onPerPage={setPerPage} /></div>}
                {needle && found.length > 0 && <div className="tiny muted" style={{ marginTop: 6 }}>The total row is for the whole report, not only the rows found.</div>}
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
