import { useEffect, useMemo, useRef, useState } from 'react';
import { Pager } from '../operator/MyRecords.jsx';
import { api, useApi } from '../../api.js';
import { Topbar } from '../../components/AdminLayout.jsx';
import { Card, Loading, Pill, useToast } from '../../components/ui.jsx';

/**
 * Masters: the lists behind the drop-downs of the New record form (Library first, then Location, Shelf, Rack …).
 * What is saved here shows at once in that drop-down when books are entered. Renaming a value also changes it on the
 * books already saved with it (not on books exported to SOUL).
 */
const VALUE_RE = /^[\p{L}\p{N}][\p{L}\p{N} .,'&()/-]*$/u;
const tidy = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');

export default function Masters() {
  const { data, error, setData } = useApi('/admin/masters');
  const [key, setKey] = useState('c_library');
  const masters = data?.masters || [];
  const cur = masters.find((m) => m.key === key) || masters[0];

  return (
    <>
      <Topbar title="Masters" />
      <div className="page">
        {!data ? <Card title="Masters"><Loading error={error} /></Card> : !masters.length ? (
          <Card title="Masters"><div className="empty-note">The New record form has no drop-down lists yet. Add a drop-down field in Settings › New record form.</div></Card>
        ) : (
          <MasterEditor key={cur.key} master={cur} onSaved={setData}
            tabs={(
              <div className="masters-tabs" role="tablist" aria-label="Lists">
                {masters.map((m) => (
                  <button key={m.key} type="button" role="tab" aria-selected={m.key === cur.key} className={`masters-tab ${m.key === cur.key ? 'on' : ''}`} onClick={() => setKey(m.key)}
                    title={m.visible ? `Drop-down "${m.label}" on the New record form` : 'Hidden on the New record form'}>
                    {m.label}<span className="masters-count">{m.options.length}</span>
                    {!m.visible && <span className="tiny muted">hidden</span>}
                  </button>
                ))}
              </div>
            )}
          />
        )}
      </div>
    </>
  );
}

function MasterEditor({ master, onSaved, tabs }) {
  const toast = useToast();
  // rows: { value, from } (from = the saved value this row started as, to know renames)
  const start = () => master.options.map((v, i) => ({ value: v, from: v, used: master.usage[i] || 0 }));
  const [rows, setRows] = useState(start);
  const [add, setAdd] = useState('');
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(25);
  const cardRef = useRef(null);
  useEffect(() => { setRows(start()); }, [master]); // eslint-disable-line react-hooks/exhaustive-deps

  const what = master.label.toLowerCase();
  const values = rows.map((r) => tidy(r.value));
  const dirty = JSON.stringify(values) !== JSON.stringify(master.options);
  const problem = (i) => {
    const v = values[i];
    if (!v) return 'Type a name or delete the row.';
    if (v.length > 80) return 'At most 80 characters.';
    if (!VALUE_RE.test(v)) return "Letters, digits, spaces and . , ' & ( ) / - only.";
    if (values.findIndex((x) => x.toLowerCase() === v.toLowerCase()) !== i) return 'Already in the list.';
    return null;
  };
  const problems = values.map((_, i) => problem(i));
  const hasProblem = problems.some(Boolean);

  const addValue = (e) => {
    e?.preventDefault();
    const v = tidy(add);
    if (!v) return;
    if (!VALUE_RE.test(v)) { toast.warning("Use letters, digits, spaces and . , ' & ( ) / - only, starting with a letter or digit."); return; }
    if (values.some((x) => x.toLowerCase() === v.toLowerCase())) { toast.warning(`"${v}" is already in the list.`); return; }
    setRows((r) => [...r, { value: v, from: null, used: 0 }]);
    setAdd(''); setQ('');
    setPage(Math.max(1, Math.ceil((rows.length + 1) / size))); // show the new row (it is added at the end)
  };
  const move = (i, d) => setRows((r) => {
    const n = [...r]; const j = i + d;
    if (j < 0 || j >= n.length) return r;
    [n[i], n[j]] = [n[j], n[i]];
    return n;
  });
  const remove = (i) => {
    const r = rows[i];
    if (r.used && !window.confirm(`${r.used} saved book${r.used === 1 ? ' uses' : 's use'} "${r.from}". Remove it from the list? Those books keep the value, but it can no longer be picked.`)) return;
    setRows((x) => x.filter((_, k) => k !== i));
  };
  const sortAZ = () => setRows((r) => [...r].sort((a, b) => tidy(a.value).localeCompare(tidy(b.value), undefined, { numeric: true, sensitivity: 'base' })));

  const save = async () => {
    if (hasProblem) { toast.warning('Fix the rows marked in red first.'); return; }
    const renames = Object.fromEntries(rows.filter((r) => r.from && tidy(r.value) !== r.from).map((r) => [r.from, tidy(r.value)]));
    const renamedUsed = rows.filter((r) => r.from && tidy(r.value) !== r.from && r.used).reduce((n, r) => n + r.used, 0);
    if (renamedUsed && !window.confirm(`Renaming also changes ${renamedUsed} saved book${renamedUsed === 1 ? '' : 's'} to the new name (not books already exported). Continue?`)) return;
    setBusy(true);
    try {
      const r = await api.put(`/admin/masters/${encodeURIComponent(master.key)}`, { options: values, renames });
      onSaved({ masters: r.masters });
      toast.success(`${master.label}: ${values.length} value${values.length === 1 ? '' : 's'} saved${r.changedBooks ? `, ${r.changedBooks} book${r.changedBooks === 1 ? '' : 's'} updated` : ''}. The New record drop-down shows them now.`, { title: 'Saved' });
    } catch (e) { toast.error(e.message, { title: 'Not saved' }); } finally { setBusy(false); }
  };

  const matches = useMemo(() => {
    const t = q.trim().toLowerCase();
    return rows.map((r, i) => ({ ...r, i })).filter((r) => !t || tidy(r.value).toLowerCase().includes(t));
  }, [rows, q]);
  const pages = Math.max(1, Math.ceil(matches.length / size));
  const pg = Math.min(page, pages);
  const shown = matches.slice((pg - 1) * size, pg * size);
  const problemCount = problems.filter(Boolean).length;

  return (
    <div ref={cardRef} className="masters-wrap">
      <Card className="masters-card"
        title={<div className="card-title">Masters <span className="muted" style={{ fontWeight: 400 }}>· the drop-down lists of the New record form</span></div>}
        right={dirty ? (
          <span className="row" style={{ gap: 6 }}>
            <span className="tiny" style={{ color: 'var(--amber)' }}>Unsaved changes</span>
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => { setRows(start()); setPage(1); }}>Undo</button>
            <button type="button" className="btn btn-sm btn-primary" disabled={busy || hasProblem} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
          </span>
        ) : <span className="tiny muted">Saved values show in the drop-down at once</span>}
      >
        {tabs}
        {!master.visible && <div className="fb-note">This field is hidden on the New record form. Show it in Settings › New record form to use this list.</div>}
        <div className="masters-tools">
          <form className="masters-add" onSubmit={addValue}>
            <input className="fb-input" maxLength={80} aria-label={`New ${what}`} placeholder={`Add a ${what}, e.g. ${master.key === 'c_library' ? 'Science Block Library' : 'name'}`} value={add} onChange={(e) => setAdd(e.target.value)} />
            <button className="btn btn-primary" disabled={!tidy(add)}>+ Add</button>
          </form>
          <input type="search" className="fb-input masters-search" placeholder={`Search ${what}…`} aria-label={`Search ${what}`} value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
          {rows.length > 1 && <button type="button" className="btn btn-sm" onClick={sortAZ} title="Sort the list A to Z">Sort A–Z</button>}
        </div>
        <div className="masters-summary tiny muted">
          {master.label}: <b>{rows.length}</b> value{rows.length === 1 ? '' : 's'}
          {q.trim() && <> · <b>{matches.length}</b> match{matches.length === 1 ? '' : 'es'} “{q.trim()}”</>}
          {problemCount > 0 && <span style={{ color: 'var(--red)' }}> · {problemCount} row{problemCount === 1 ? '' : 's'} to fix</span>}
          {q.trim() && <span> · Clear the search to change the order</span>}
        </div>

        <div className="table-scroll">
          <table className="table masters-table">
            <colgroup><col className="c-sno" /><col /><col className="c-used" /><col className="c-act" /></colgroup>
            <thead><tr><th className="r">S.No</th><th>{master.label}</th><th className="r">Books using it</th><th className="r">Actions</th></tr></thead>
            <tbody>
              {shown.length === 0 && <tr><td colSpan={4} className="muted center" style={{ padding: 20 }}>{rows.length ? 'Nothing matches the search.' : `No ${what} yet. Add the first one above.`}</td></tr>}
              {shown.map((r) => {
                const p = problems[r.i];
                const renamed = r.from && tidy(r.value) !== r.from;
                return (
                  <tr key={`${r.from ?? 'new'}-${r.i}`}>
                    <td className="r muted">{r.i + 1}</td>
                    <td>
                      <input className={`fb-input ${p ? 'bad' : ''}`} maxLength={80} value={r.value} aria-label={`${master.label} ${r.i + 1}`}
                        onChange={(e) => setRows((x) => x.map((y, k) => (k === r.i ? { ...y, value: e.target.value } : y)))} />
                      {p ? <div className="fb-err">{p}</div>
                        : !r.from ? <div className="tiny" style={{ color: 'var(--green)', marginTop: 3 }}>New · saved when you click Save</div>
                          : renamed ? <div className="tiny muted" style={{ marginTop: 3 }}>Renamed from “{r.from}”{r.used ? ` · ${r.used} book${r.used === 1 ? '' : 's'} will change too` : ''}</div> : null}
                    </td>
                    <td className="r">{r.used ? <Pill tone="blue">{r.used}</Pill> : <span className="muted">0</span>}</td>
                    <td className="r masters-act">
                      <button type="button" className="ord-btn" disabled={r.i === 0 || !!q.trim()} onClick={() => move(r.i, -1)} title="Move up" aria-label="Move up">↑</button>
                      <button type="button" className="ord-btn" disabled={r.i === rows.length - 1 || !!q.trim()} onClick={() => move(r.i, 1)} title="Move down" aria-label="Move down">↓</button>
                      <button type="button" className="btn btn-sm btn-ghost" onClick={() => remove(r.i)}>Delete</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {matches.length > 0 && (
          <Pager page={pg} pages={pages} total={matches.length} perPage={size} anchor={cardRef}
            onPage={setPage} onPerPage={(n) => { setSize(n); setPage(1); }} />
        )}
        <div className="tiny muted masters-foot">
          The order here is the order in the drop-down. Renaming a value also changes the books already saved with it (not books exported to SOUL). Deleting keeps the value on saved books, but it can no longer be picked.
        </div>
      </Card>
    </div>
  );
}
