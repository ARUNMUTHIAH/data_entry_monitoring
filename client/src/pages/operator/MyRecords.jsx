import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useApi, userId } from '../../api.js';
import { Card, Pill, SecureImg } from '../../components/ui.jsx';
import { imageUrl } from '../../components/BookImage.jsx';
import TagWriter from '../../components/TagWriter.jsx';

/** Book cover thumbnail; the same "no image" picture when there is none or it does not load. */
function Thumb({ id, title }) {
  const [broken, setBroken] = useState(false);
  if (!id || broken) return <span className="rec-thumb none" title="No book image"><span>No<br />image</span></span>;
  return <SecureImg className="rec-thumb" src={imageUrl(id)} alt={title ? `Cover of ${title}` : 'Book cover'} loading="lazy" onError={() => setBroken(true)} />;
}

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-11-19" -> "19 Nov 2026" */
const dayText = (s) => { const [y, m, d] = String(s || '').split('-'); return y && m && d ? `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}` : ''; };
/** Minutes as text: under an hour "45 min", else "1 h 04 m". */
const hm = (min) => { const m = Math.max(0, Math.round(min || 0)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} m`; };
function presets() {
  const now = new Date();
  const yest = new Date(now); yest.setDate(now.getDate() - 1);
  const monday = new Date(now); monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
  return [
    ['All', '', ''],
    ['Today', iso(now), iso(now)],
    ['Yesterday', iso(yest), iso(yest)],
    ['This week', iso(monday), iso(now)],
    ['This month', iso(new Date(now.getFullYear(), now.getMonth(), 1)), iso(now)],
  ];
}

export default function MyRecords() {
  // Operators use /operator/…; an admin who enters books has the same list under /admin/… (no shift, so no working time)
  const base = useLocation().pathname.startsWith('/admin') ? '/admin' : '/operator';
  const isAdmin = base === '/admin';
  const today = iso(new Date());
  const [range, setRange] = useState({ from: '', to: '' });
  const bad = range.from && range.to && range.to < range.from;
  const qs = new URLSearchParams(Object.entries(range).filter(([, v]) => v)).toString();
  const { data, error, loading, reload } = useApi(bad ? '/records' : `/records${qs ? `?${qs}` : ''}`);
  const [tagging, setTagging] = useState(null); // the record whose accession is being written to a tag
  const { data: formCfg } = useApi('/form-config');
  const tagWritingOn = !!formCfg?.tagWriting; // Settings: RFID reader writes accession to tags
  // Working time for the same dates. Refreshed every minute while the dates include today (the shift is running).
  const { data: work, reload: reloadWork, loading: workLoading } = useApi(isAdmin ? null : `/operator/${userId()}/worktime${!bad && qs ? `?${qs}` : ''}`);
  const withToday = !range.to || range.to >= today;
  const workTick = useRef(false); // the background refresh every minute does not dim the cards
  useEffect(() => {
    if (!withToday || isAdmin) return undefined;
    const t = setInterval(() => { workTick.current = true; reloadWork().finally(() => { workTick.current = false; }); }, 60 * 1000);
    return () => clearInterval(t);
  }, [withToday, isAdmin, reloadWork]);
  const oneDay = !!range.from && range.from === range.to;
  const [q, setQ] = useState('');
  const [show, setShow] = useState('all');

  const rows = useMemo(() => {
    const list = data || [];
    const k = q.trim().toLowerCase();
    return list.filter((r) => (show === 'drafts' ? r.draft : show === 'saved' ? !r.draft : true))
      .filter((r) => !k || [r.acc, r.title, r.isbn, r.author].some((v) => String(v || '').toLowerCase().includes(k)));
  }, [data, q, show]);
  // Pages: the list can be long, so it is shown a page at a time. A new filter or search goes back to page 1.
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(25);
  useEffect(() => { setPage(1); }, [q, show, range.from, range.to, perPage]);
  const pages = Math.max(1, Math.ceil(rows.length / perPage));
  const cur = Math.min(page, pages);
  const pageRows = rows.slice((cur - 1) * perPage, cur * perPage);
  const drafts = (data || []).filter((r) => r.draft).length;
  const saved = (data || []).length - drafts;

  // Cards for the records in the chosen dates (and search)
  const sum = useMemo(() => {
    const done = rows.filter((r) => !r.draft);
    return {
      books: new Set(done.map((r) => r.batch || r.key)).size, // copies saved together count as one book
      copies: done.length,
      clean: done.filter((r) => r.result?.tone === 'green').length,
      flagged: done.filter((r) => r.result?.tone && r.result.tone !== 'green' && r.result.tone !== 'gray').length,
      drafts: rows.filter((r) => r.draft).length,
      days: new Set(done.map((r) => r.savedDate).filter(Boolean)).size,
    };
  }, [rows]);
  const rangeText = !range.from && !range.to ? 'All dates'
    : range.from === range.to ? dayText(range.from)
      : `${range.from ? dayText(range.from) : 'Start'} to ${range.to ? dayText(range.to) : 'today'}`;

  return (
    <div className="op-page">
      <div className="between">
        <div>
          <div className="page-title">My records</div>
          <div className="small muted" style={{ marginTop: 3 }}>Every record you saved, newest first. Open one to correct it.</div>
        </div>
        <Link to={`${base}/new-record`} className="btn btn-primary btn-lg">Enter a new book</Link>
      </div>

      <div className="card">
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <span className="small bold">Saved between</span>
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

      {/* While new figures load for a changed filter, the old ones are dimmed (not shown as if current) */}
      <div className={`grid stat-cards ${(loading && data) || (workLoading && work && !workTick.current) ? 'refreshing' : ''}`} style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))' }}>
        {/* Working time for the chosen dates (operators: from their shift) */}
        {!isAdmin && <div className="card">
          <div className="stat-label">{oneDay ? (range.from === today ? 'Working time today' : 'Working time') : 'Working time'}</div>
          <div className="stat-value">{work ? work.entering : '…'}</div>
          {work && (
            <>
              <div className="stat-sub" style={{ marginTop: 8 }}>
                {oneDay
                  ? (work.loginTime
                    ? `Logged in ${work.loginTime}${work.lateToday ? ` (${hm(work.lateToday)} late)` : ''}${work.logoutTime ? ` · out ${work.logoutTime}` : ''} · break ${hm(work.breakMin)}`
                    : 'Not logged in on this day')
                  : (work.days
                    ? `${work.days} ${work.days === 1 ? 'day' : 'days'} worked · break ${work.breakText}${work.lateDays ? ` · late on ${work.lateDays} ${work.lateDays === 1 ? 'day' : 'days'}` : ''}`
                    : 'No working days in these dates')}
              </div>
              <div className="stat-sub" style={{ marginTop: 6 }}>
                {rangeText}: <b>{sum.copies}</b> {sum.copies === 1 ? 'copy' : 'copies'} of <b>{sum.books}</b> {sum.books === 1 ? 'book' : 'books'} · target {work.dailyTarget * Math.max(1, work.days)}
              </div>
            </>
          )}
        </div>}
        <div className="card">
          <div className="stat-label">Books entered</div>
          <div className="stat-value">{sum.books}</div>
          <div className="stat-sub" style={{ marginTop: 8 }}>{rangeText}{sum.days > 1 ? ` · ${sum.days} days` : ''}</div>
        </div>
        <div className="card">
          <div className="stat-label">Copies saved</div>
          <div className="stat-value">{sum.copies}</div>
          <div className="stat-sub" style={{ marginTop: 8 }}>{sum.copies > sum.books ? `${sum.copies - sum.books} extra ${sum.copies - sum.books === 1 ? 'copy' : 'copies'} from quantity` : 'One copy per book'}</div>
        </div>
        <div className="card">
          <div className="stat-label">Saved with no flags</div>
          <div className="stat-value">{sum.clean}</div>
          <div className="stat-sub" style={{ marginTop: 8 }}>{sum.flagged ? `${sum.flagged} with flags` : 'No flags'}</div>
        </div>
        <div className="card">
          <div className="stat-label">Drafts</div>
          <div className="stat-value">{sum.drafts}</div>
          <div className="stat-sub" style={{ marginTop: 8 }}>{sum.drafts ? 'Not saved yet. Open them to finish.' : 'Nothing left unfinished'}</div>
        </div>
      </div>

      <Card
        title={(
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <div className="tabs-pill">
              <button className={show === 'all' ? 'on' : ''} onClick={() => setShow('all')}>All <b>{(data || []).length}</b></button>
              <button className={show === 'saved' ? 'on' : ''} onClick={() => setShow('saved')}>Saved <b>{saved}</b></button>
              <button className={show === 'drafts' ? 'on' : ''} onClick={() => setShow('drafts')}>Drafts <b>{drafts}</b></button>
            </div>
            <input className="search-input" placeholder="Search accession, title, ISBN" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
        )}
      >
        {error && <div className="small muted">Could not load: {error}</div>}
        <div className="table-scroll"><table className="table">
          <thead><tr><th style={{ width: 46 }}>Image</th><th>Date saved</th><th>Accession</th><th>Title</th><th>ISBN</th><th>Copy</th><th>Result</th><th /></tr></thead>
          <tbody>
            {pageRows.map((r) => (
              <tr key={r.key}>
                <td><Thumb id={r.coverImageId} title={r.title} /></td>
                <td className="muted" style={{ whiteSpace: 'nowrap' }}>
                  <div style={{ color: 'var(--ink, #111)' }}>{dayText(r.savedDate)}</div>
                  {r.saved}{r.updated && <div className="tiny">edited {r.updated}</div>}
                </td>
                <td className="mono">{r.draft ? <span className="muted">Draft</span> : r.acc || <span className="muted">None yet</span>}</td>
                <td className="bold">{r.title}</td>
                <td className="mono muted">{r.isbn}</td>
                <td className="muted">{r.draft ? (r.copies > 1 ? `${r.copies} copies` : '') : r.copies > 1 ? `${r.copy} of ${r.copies}` : ''}</td>
                <td><Pill tone={r.result.tone}>{r.result.label}</Pill></td>
                <td className="r">
                  {r.draft
                    ? <Link className="btn btn-sm btn-continue" to={`${base}/new-record?draft=${r.key}`}>Continue</Link>
                    : (
                      <span className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                        {tagWritingOn && r.acc && (
                          <button
                            type="button"
                            className={`btn btn-sm ${r.tagWritten ? 'btn-tag-done' : 'btn-tag'}`}
                            onClick={() => setTagging(r)}
                            title={r.tagWritten ? `Accession written to tag ${r.rfid} at ${r.tagWritten}. Click to write it again.` : 'Write the accession number to an RFID tag'}
                          >{r.tagWritten ? '✓ Tag' : 'Tag'}</button>
                        )}
                        <Link className="btn btn-sm btn-edit" to={`${base}/records/${r.key}/edit`}>Edit</Link>
                      </span>
                    )}
                </td>
              </tr>
            ))}
            {data && !rows.length && <tr><td colSpan={8} className="muted">No records match.</td></tr>}
          </tbody>
        </table></div>
        {rows.length > 0 && <Pager page={cur} pages={pages} total={rows.length} perPage={perPage} onPage={setPage} onPerPage={setPerPage} />}
      </Card>
      {tagging && <TagWriter items={[{ ...tagging, expect: '' }]} onClose={() => setTagging(null)} onDone={reload} />}
    </div>
  );
}

/** Page numbers to show: first, last, and the pages around the current one, with gaps ("…") between. */
function pageList(page, pages) {
  const want = new Set([1, pages, page - 1, page, page + 1].filter((n) => n >= 1 && n <= pages));
  const out = [];
  let prev = 0;
  for (const n of [...want].sort((a, b) => a - b)) {
    if (n - prev > 1) out.push(n - prev === 2 ? n - 1 : `gap${n}`);
    out.push(n);
    prev = n;
  }
  return out;
}

/** anchor (optional): a ref to the card the table is in; a new page scrolls back to it instead of to the top of the screen */
export function Pager({ page, pages, total, perPage, onPage, onPerPage, anchor, sizes = [10, 25, 50, 100] }) {
  const first = total ? (page - 1) * perPage + 1 : 0;
  const last = Math.min(total, page * perPage);
  const go = (n) => {
    onPage(Math.min(pages, Math.max(1, n)));
    if (anchor?.current) anchor.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    else window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  return (
    <div className="pager">
      <span className="small muted">Showing <b>{first}</b>–<b>{last}</b> of <b>{total}</b></span>
      <div className="pager-pages">
        <button className="btn btn-sm" onClick={() => go(page - 1)} disabled={page <= 1} aria-label="Previous page">‹ Prev</button>
        {pageList(page, pages).map((n) => (typeof n === 'string'
          ? <span key={n} className="muted small pager-gap">…</span>
          : <button key={n} className={`btn btn-sm ${n === page ? 'btn-primary' : ''}`} onClick={() => go(n)} aria-current={n === page ? 'page' : undefined}>{n}</button>))}
        <button className="btn btn-sm" onClick={() => go(page + 1)} disabled={page >= pages} aria-label="Next page">Next ›</button>
      </div>
      <label className="small muted row" style={{ gap: 6 }}>
        Per page
        <select className="date-input" value={perPage} onChange={(e) => onPerPage(Number(e.target.value))}>
          {sizes.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
    </div>
  );
}
