import { useEffect, useMemo, useRef, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { api, userId, useApi } from '../../api.js';
import { Pill, useToast } from '../../components/ui.jsx';
import { RecordFields } from '../../components/RecordForm.jsx';
import { problemFields, spotCheckEditable } from '../../../../shared/sendBack.js';

// A sent-back record shows every field, locked, except the field(s) the reviewer questioned: only those can be changed
// (cur.editable). When the reviewer questioned no particular field (e.g. a spot check), the fields the checks find a
// problem in are shown (e.g. an empty mandatory Publisher); with no problem at all, the main book details. The server
// refuses a change to a field that was not questioned. Accession number and RFID tag stay as saved; the number of copies is not changed here.

export default function SentBack() {
  const { data: list, setData } = useApi(`/operator/${userId()}/sentback`);
  const { data: config } = useApi('/form-config');
  const { reloadDay } = useOutletContext();
  const toast = useToast();
  const [sel, setSel] = useState(null);
  const [fields, setFields] = useState({});
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef();

  useEffect(() => {
    if (list?.length && !list.find((r) => r.key === sel)) setSel(list[0].key);
  }, [list, sel]);
  const cur = list?.find((r) => r.key === sel);
  useEffect(() => { if (cur) { setFields(cur.fields); setResult(null); setProblemKeys(null); } }, [cur]);
  // Fields with a problem, from the first check of this record: they stay shown while the operator fixes them
  const [problemKeys, setProblemKeys] = useState(null);
  useEffect(() => {
    if (!result || problemKeys) return;
    setProblemKeys(problemFields(result));
  }, [result, problemKeys]);

  // The same checks as New record, run as the operator corrects the book
  useEffect(() => {
    if (!cur) return undefined;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => api.post('/checks', { fields, selfKeys: [cur.key] }).then(setResult).catch(() => {}), 300);
    return () => clearTimeout(timer.current);
  }, [fields, cur]);

  // A corrected ISBN is a different book: offer to load its details (title, author, publisher …) from the ISBN
  const [looking, setLooking] = useState(false);
  const cleanIsbnOf = (v) => String(v || '').replace(/[^0-9Xx]/g, '').toUpperCase();
  const lookUpNewIsbn = async () => {
    const isbn = cleanIsbnOf(fields.isbn);
    setLooking(true);
    try {
      const r = await api.get(`/isbn/${isbn}`);
      if (!r.found) { toast.warning(r.note || 'Nothing was found for this ISBN. Correct the details by hand.', { title: 'Not found' }); return; }
      const filled = [];
      setFields((f) => {
        const next = { ...f };
        for (const k of Object.keys(f)) {
          if (['isbn', 'accession', 'rfid', 'quantity', 'bookNumber', 'callNumber', 'classScheme'].includes(k)) continue;
          if (shownKeys && !shownKeys.includes(k)) continue; // not questioned by the reviewer: stays as saved
          const v = r.book?.[k];
          if (v === undefined || v === null || String(v).trim() === '' || typeof v === 'object') continue;
          if (String(next[k] ?? '') !== String(v)) { next[k] = String(v); filled.push(labelOf[k] || k); }
        }
        return next;
      });
      toast.success(filled.length ? `Filled from ${r.source}: ${filled.join(', ')}. Check them against the book.` : 'The details already match this ISBN.', { title: 'Details loaded' });
    } catch (e) { toast.error(e.message, { title: 'Look-up failed' }); } finally { setLooking(false); }
  };

  const labelOf = useMemo(() => Object.fromEntries((config?.fields || []).map((f) => [f.key, f.label])), [config]);
  if (!list) return <div className="op-page muted">Loading…</div>;

  const changed = cur ? Object.keys(fields).filter((k) => !['accession', 'rfid'].includes(k) && String(fields[k] ?? '') !== String(cur.fields[k] ?? '')) : [];

  const resubmit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.post(`/operator/${userId()}/sentback/${cur.key}/resubmit`, { fields });
      toast.success(`${cur.title} is back with the reviewer.`, { title: 'Resubmitted' });
      const rest = list.filter((r) => r.key !== cur.key);
      setData(rest);
      setSel(rest[0]?.key || null);
      reloadDay?.();
    } catch (e) { toast.error(e.message, { title: 'Not resubmitted' }); } finally { setBusy(false); }
  };
  const ask = async () => {
    const text = window.prompt(`Your question to the reviewer about "${cur.title}":`);
    if (!text?.trim()) return;
    try { await api.post(`/operator/${userId()}/sentback/${cur.key}/question`, { text }); toast.success('The reviewers will see it in their notifications.', { title: 'Question sent' }); } catch (e) { toast.error(e.message, { title: 'Question not sent' }); }
  };
  const skip = () => {
    const idx = list.findIndex((r) => r.key === sel);
    setSel(list[(idx + 1) % list.length].key);
  };

  // What this record shows and lets the operator change: the questioned field(s), else the fields with a problem,
  // else the main book details
  const shownKeys = !cur || !config ? null
    : cur.editable || (problemKeys === null ? null : spotCheckEditable(problemKeys, config.fields.filter((f) => f.visible).map((f) => f.key)));
  const newIsbn = cur && cleanIsbnOf(fields.isbn) !== cleanIsbnOf(cur.fields.isbn) && /^(\d{9}[\dX]|\d{13})$/.test(cleanIsbnOf(fields.isbn));

  return (
    <div className="op-page">
      <div className="between">
        <div>
          <div className="page-title">Sent back to me</div>
          <div className="small muted" style={{ marginTop: 3 }}>A reviewer returned these with a note. Fix the book in hand and resubmit.</div>
          <ol className="sb-steps small">
            <li><b>Read the note</b> from the reviewer (red box).</li>
            <li><b>Correct the record</b>: only the field to fix can be changed (the one the reviewer questioned, or the one with an error). The other fields are shown greyed for reference.</li>
            <li><b>Resubmit for review</b>. The record goes back to the reviewer; it counts for payment once accepted.</li>
          </ol>
        </div>
        {list.length > 0 && <Pill tone="amber">{list.length} record{list.length > 1 ? 's' : ''} · not paid until accepted</Pill>}
      </div>

      {list.length === 0 ? <div className="card muted">Nothing sent back. Well done.</div> : (
        <div className="grid" style={{ gridTemplateColumns: 'minmax(220px, 1fr) minmax(0, 2.6fr)', alignItems: 'start' }}>
          <div>
            {list.map((r) => (
              <div key={r.key} className={`sb-item ${r.key === sel ? 'on' : ''}`} onClick={() => setSel(r.key)}>
                <div className="between"><Pill tone="red">{r.flag}</Pill><span className="small muted mono">{r.acc || 'no accession'}</span></div>
                <div className="bold" style={{ marginTop: 6, fontSize: 12.5 }}>{r.title}</div>
              </div>
            ))}
          </div>

          {cur && (
            <div className="card" style={{ display: 'flex', flexDirection: 'column' }}>
              <div className="between">
                <div>
                  <div style={{ fontSize: 15, fontWeight: 600 }}>{cur.title}</div>
                  <div className="tiny muted" style={{ marginTop: 2 }}>{cur.acc ? `Accession ${cur.acc}` : 'No accession yet'} · saved {cur.savedDate} at {cur.savedAt}{cur.shelf ? ` · shelf position ${cur.shelf}` : ''}</div>
                </div>
                <Pill tone="red">Sent back</Pill>
              </div>
              <div className="row" style={{ alignItems: 'flex-start', gap: 10, background: '#fdf1f2', border: '1px solid #f6cdd1', borderRadius: 8, padding: '10px 12px', margin: '12px 0' }}>
                <span className="avatar">{cur.note.initials}</span>
                <div><div className="bold" style={{ fontSize: 12 }}>Note from {cur.note.from}, {cur.note.time}</div><div className="small" style={{ marginTop: 3, lineHeight: 1.5 }}>{cur.note.text}</div></div>
              </div>
              {shownKeys ? (
                <RecordFields
                  config={config}
                  values={fields}
                  onChange={(k, val) => setFields((f) => ({ ...f, [k]: val }))}
                  status={result?.field || {}}
                  showErrors
                  // Only the field(s) the reviewer questioned are shown; with nothing particular questioned, every field
                  hide={['quantity']}
                  editable={shownKeys}
                  display={{ accession: cur.acc, rfid: cur.rfid }}
                  addons={cur.field ? { [cur.field]: <b className="red tiny">in doubt</b> } : {}}
                  below={newIsbn ? { isbn: <button type="button" className="link-btn tiny" style={{ marginTop: 3 }} onClick={lookUpNewIsbn} disabled={looking}>{looking ? 'Looking up…' : "New ISBN: load this book's details"}</button> } : {}}
                />
              ) : <div className="small muted">Checking the record…</div>}
              {result?.checks?.filter((c) => c.tone !== 'green').length > 0 && (
                <div style={{ marginTop: 4 }}>
                  {result.checks.filter((c) => c.tone !== 'green').map((c, i) => (
                    <div key={i} className={`check-item ${c.tone}`}>
                      <span className={c.kind === 'AI' ? 'tag-ai' : 'tag-rule'}>{c.kind}</span>
                      <span>{c.bold && <b>{c.bold}</b>}{c.bold && c.text && !/^[:\s]/.test(c.text) ? ' ' : ''}{c.text}
                        {c.fix && <> <span className="underline" onClick={() => setFields((f) => ({ ...f, [c.fix.field]: c.fix.value }))}>Change it</span></>}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <div className="section-label" style={{ marginTop: 8 }}>What changed</div>
              <div style={{ marginTop: 6 }}>
                {changed.length === 0 && <div className="small muted">Nothing yet. Fix the field in doubt above.</div>}
                {changed.map((k) => (
                  <div key={k} className="row small" style={{ marginBottom: 4 }}>
                    <span className="chip">{labelOf[k] || k}</span>
                    <span className="muted mono">{String(cur.fields[k] ?? '') || '(empty)'}</span>
                    <span>→</span>
                    <b className="mono">{fields[k]}</b>
                  </div>
                ))}
              </div>
              <div className="row" style={{ justifyContent: 'flex-end', paddingTop: 14 }}>
                {list.length > 1 && <button className="btn" onClick={skip}>Skip for now</button>}
                <button className="btn" onClick={ask}>Ask a question</button>
                <button className="btn btn-primary btn-lg" onClick={resubmit} disabled={busy || result?.blocked}>{busy ? 'Sending…' : 'Resubmit for review'}</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
