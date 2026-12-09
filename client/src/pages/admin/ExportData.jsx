import { useEffect, useRef, useState } from 'react';
import { useApi, fmtUS } from '../../api.js';
import { Topbar } from '../../components/AdminLayout.jsx';
import { Card, DownloadLink, Loading, Pill } from '../../components/ui.jsx';
import { IconDownload } from '../../components/Icons.jsx';

const FORMATS = [
  ['csv', 'Excel (CSV)', 'Opens in Excel or Google Sheets. One row per book, one column per field.'],
  ['marc', 'MARC 21 text (.mrk)', 'For library software (Koha, SOUL and others). Convert to .mrc with MarcEdit if needed.'],
];
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function presets(projectStart) {
  const now = new Date();
  const monday = new Date(now); monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
  return [
    ['Today', iso(now), iso(now)],
    ['This week', iso(monday), iso(now)],
    ['This month', iso(new Date(now.getFullYear(), now.getMonth(), 1)), iso(now)],
    ['Last month', iso(new Date(now.getFullYear(), now.getMonth() - 1, 1)), iso(new Date(now.getFullYear(), now.getMonth(), 0))],
    ...(projectStart ? [['Whole project', projectStart, iso(now)]] : []),
  ];
}

/** Several operators: a button that opens a list of tick boxes. Nothing ticked = everyone. */
function OperatorPicker({ list, value, onChange }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const box = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (box.current && !box.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  const names = Object.fromEntries(list.map((o) => [o.id, o.name]));
  const toggle = (id) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  const k = q.trim().toLowerCase();
  const shown = list.filter((o) => !k || `${o.name} ${o.id}`.toLowerCase().includes(k));
  const label = !value.length ? 'Everyone'
    : value.length === 1 ? `${names[value[0]] || value[0]}`
      : value.length === list.length ? `All ${list.length} operators`
        : `${value.length} operators: ${value.map((id) => names[id] || id).join(', ')}`;

  return (
    <div className="op-picker" ref={box}>
      <button type="button" className="date-input op-picker-btn" onClick={() => setOpen(!open)} aria-expanded={open} title={label}>
        <span className="op-picker-label">{label}</span><span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="op-picker-menu" role="listbox" aria-multiselectable="true">
          {list.length > 6 && <input className="date-input" style={{ width: '100%', marginBottom: 6 }} placeholder="Search operator" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />}
          <div className="row" style={{ gap: 6, marginBottom: 6 }}>
            <button type="button" className="btn btn-sm" onClick={() => onChange(list.map((o) => o.id))}>All</button>
            <button type="button" className="btn btn-sm" onClick={() => onChange([])} disabled={!value.length}>Clear (everyone)</button>
          </div>
          <div className="op-picker-list">
            {shown.map((o) => (
              <label key={o.id} className="row small op-picker-item">
                <input type="checkbox" checked={value.includes(o.id)} onChange={() => toggle(o.id)} /> {o.name} <span className="muted">({o.id})</span>
              </label>
            ))}
            {!shown.length && <div className="small muted" style={{ padding: 6 }}>No operator matches.</div>}
          </div>
        </div>
      )}
      {value.length > 0 && (
        <div className="row" style={{ gap: 4, flexWrap: 'wrap', marginTop: 6 }}>
          {value.map((id) => (
            <span key={id} className="op-chip">{names[id] || id}<button type="button" onClick={() => toggle(id)} aria-label={`Remove ${names[id] || id}`}>✕</button></span>
          ))}
        </div>
      )}
    </div>
  );
}

/** Export data: book records saved between two dates, as a file. */
export default function ExportData() {
  const today = iso(new Date());
  const { data: project } = useApi('/admin/settings');
  const [f, setF] = useState({ from: iso(new Date(new Date().getFullYear(), new Date().getMonth(), 1)), to: today, scope: 'accepted', operators: [] });
  const [format, setFormat] = useState('csv');
  // No operator ticked = everyone
  const qs = `from=${f.from}&to=${f.to}&scope=${f.scope}${f.operators.length ? `&operators=${encodeURIComponent(f.operators.join(','))}` : ''}`;
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  // Wrong dates: say so, and do not show the records of the dates picked before
  const dateProblem = !f.from || !f.to ? 'Pick both dates.'
    : f.to < f.from ? 'The second date is before the first. Pick a "to" date on or after the "from" date.'
      : f.to > today || f.from > today ? 'Dates in the future have no records. Pick today or earlier.' : null;
  const bad = !!dateProblem;
  const { data, error } = useApi(`/admin/export?${bad ? 'from=&to=' : qs}`);

  return (
    <>
      <Topbar title="Export data" />
      <div className="page">
        <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.6fr)', alignItems: 'start' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <Card title="1. Which records">
              <div className="small" style={{ marginBottom: 6 }}>Saved between</div>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <input type="date" className="date-input" value={f.from} max={f.to && f.to < today ? f.to : today} onChange={set('from')} aria-invalid={bad} />
                <span className="muted small">and</span>
                <input type="date" className="date-input" value={f.to} min={f.from} max={today} onChange={set('to')} aria-invalid={bad} />
              </div>
              <div className="row" style={{ gap: 4, flexWrap: 'wrap', marginTop: 8 }}>
                {presets(project?.project?.startDate).map(([label, a, b]) => (
                  <button key={label} className={`btn btn-sm ${f.from === a && f.to === b ? 'btn-primary' : ''}`} onClick={() => setF({ ...f, from: a, to: b })}>{label}</button>
                ))}
              </div>
              {bad && <div className="small" role="alert" style={{ color: 'var(--red)', marginTop: 6 }}>{dateProblem}</div>}

              <div className="small" style={{ margin: '14px 0 6px' }}>Include</div>
              {(data?.scopes || [{ key: 'accepted', label: 'Accepted records only' }, { key: 'all', label: 'All saved records' }]).map((s) => (
                <label key={s.key} className="row small" style={{ gap: 6, marginBottom: 4, cursor: 'pointer' }}>
                  <input type="radio" name="scope" checked={f.scope === s.key} onChange={() => setF({ ...f, scope: s.key })} /> {s.label}
                </label>
              ))}

              <div className="small" style={{ margin: '14px 0 6px' }}>Operators</div>
              <OperatorPicker list={data?.operatorList || []} value={f.operators} onChange={(operators) => setF({ ...f, operators })} />
            </Card>

            <Card title="2. File type">
              {FORMATS.map(([k, label, help]) => (
                <label key={k} className="row" style={{ gap: 8, alignItems: 'flex-start', marginBottom: 8, cursor: 'pointer' }}>
                  <input type="radio" name="format" checked={format === k} onChange={() => setFormat(k)} style={{ marginTop: 3 }} />
                  <span><span className="small bold">{label}</span><span className="tiny muted" style={{ display: 'block' }}>{help}</span></span>
                </label>
              ))}
            </Card>
          </div>

          <Card title="3. Check and download">
            {bad ? <div className="empty-note" role="alert" style={{ color: 'var(--red)' }}>{dateProblem} Nothing is shown until the dates are right.</div> : !data ? <Loading error={error} /> : (
              <>
                <div className="export-summary">
                  <div>
                    <div className="export-count">{fmtUS(data.count)}</div>
                    <div className="small muted">{data.count === 1 ? 'record' : 'records'} saved from <b>{data.periodLabel}</b>{data.operators > 1 ? `, by ${data.operators} operators` : ''}</div>
                  </div>
                  <DownloadLink
                    className="btn btn-primary btn-lg"
                    url={`/api/admin/export/download?${qs}&format=${format}`}
                    disabled={!data.count || bad}
                  >
                    <IconDownload size={14} /> Download {format === 'marc' ? 'MARC file' : 'Excel file'}
                  </DownloadLink>
                </div>
                {/* The same records as a .zip folder: each book's image saved under its accession number */}
                {(() => {
                  const tooMany = data.count > (data.imageMax || Infinity);
                  const off = !data.count || bad || tooMany;
                  return (
                    <div className="export-images">
                      <DownloadLink className="btn btn-lg" url={`/api/admin/export/images?${qs}`} disabled={off}>
                        <IconDownload size={14} /> Download images with accession numbers
                      </DownloadLink>
                      <div className="tiny muted">
                        {tooMany
                          ? `Up to ${fmtUS(data.imageMax)} records per image download. Pick fewer dates or one operator.`
                          : <>A .zip with one folder: each image named by its accession number (e.g. <span className="mono">073453.jpg</span>), plus <span className="mono">list.csv</span> saying which book each file is. {fmtUS(data.withImage || 0)} of {fmtUS(data.count)} {data.count === 1 ? 'record has' : 'records have'} an image.</>}
                      </div>
                    </div>
                  );
                })()}
                {data.count === 0 && <div className="empty-note">No {f.scope === 'accepted' ? 'accepted ' : ''}records were saved in these dates. Pick other dates{f.scope === 'accepted' ? ', or include all saved records' : ''}.</div>}
                {data.waiting > 0 && <div className="row small" style={{ gap: 6, marginTop: 8 }}><Pill tone="amber">Note</Pill> {fmtUS(data.waiting)} more record{data.waiting === 1 ? ' is' : 's are'} from these dates but still waiting for review, so not included.</div>}
                {data.withoutAccession > 0 && <div className="row small" style={{ gap: 6, marginTop: 6 }}><Pill tone="amber">Note</Pill> {fmtUS(data.withoutAccession)} record{data.withoutAccession === 1 ? ' has' : 's have'} no accession number yet.</div>}
                {data.count > 0 && (
                  <>
                    <div className="small" style={{ margin: '14px 0 6px' }}>First {data.sample.length} of {fmtUS(data.count)} rows · {data.columns.length} columns</div>
                    <div className="export-preview">
                      <table className="table">
                        <thead><tr>{data.columns.map((c) => <th key={c}>{c}</th>)}</tr></thead>
                        <tbody>{data.sample.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j}>{v || <span className="muted">—</span>}</td>)}</tr>)}</tbody>
                      </table>
                    </div>
                  </>
                )}
                <div className="tiny muted" style={{ marginTop: 10 }}>Exporting does not change any record. The columns follow Settings, New record form.</div>
              </>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
