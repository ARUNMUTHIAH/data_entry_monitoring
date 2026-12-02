import { callNumberOf } from '../../../../shared/classification.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { api, userId, useApi } from '../../api.js';
import { Pill, useToast } from '../../components/ui.jsx';

// Fields shown for a sent-back record. The field the reviewer questioned is always shown.
const SHOWN = ['isbn', 'title', 'edition', 'author', 'publisher', 'year', 'ddc'];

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
  useEffect(() => { if (cur) { setFields(cur.fields); setResult(null); } }, [cur]);

  // The same checks as New record, run as the operator corrects the book
  useEffect(() => {
    if (!cur) return undefined;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => api.post('/checks', { fields, selfKeys: [cur.key] }).then(setResult).catch(() => {}), 300);
    return () => clearTimeout(timer.current);
  }, [fields, cur]);

  const labelOf = useMemo(() => Object.fromEntries((config?.fields || []).map((f) => [f.key, f.label])), [config]);
  if (!list) return <div className="op-page muted">Loading…</div>;

  const keys = cur ? [...new Set([...(cur.field && !SHOWN.includes(cur.field) ? [cur.field] : []), ...SHOWN])].filter((k) => labelOf[k] || SHOWN.includes(k)) : [];
  const set = (k) => (e) => setFields((f) => ({ ...f, [k]: e.target.value }));
  const changed = cur ? Object.keys(fields).filter((k) => !['bookNumber', 'callNumber', 'accession'].includes(k) && String(fields[k] ?? '') !== String(cur.fields[k] ?? '')) : [];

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

  const st = result?.field || {};
  const fld = (k, n) => {
    const s = st[k];
    return (
      <div className={`fld ${s?.tone || ''}`} key={k}>
        <label><span>{labelOf[k] || k}{cur.field === k && <b className="red"> · in doubt</b>}</span><span className="n">{n}</span></label>
        <input value={fields[k] ?? ''} onChange={set(k)} />
        {s?.text && <div className="msg">{s.text}</div>}
      </div>
    );
  };
  const ro = (label, v) => (
    <div className="fld" key={label}>
      <label><span>{label}</span></label>
      <input value={v || ''} readOnly />
    </div>
  );

  return (
    <div className="op-page">
      <div className="between">
        <div>
          <div className="page-title">Sent back to me</div>
          <div className="small muted" style={{ marginTop: 3 }}>A reviewer returned these with a note. Fix the book in hand and resubmit.</div>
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
            <div className="card" style={{ minHeight: 500, display: 'flex', flexDirection: 'column', padding: 16 }}>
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
              <div className="fgrid" style={{ gridTemplateColumns: 'repeat(3, minmax(0,1fr))' }}>
                {keys.map((k, i) => fld(k, i + 1))}
                {ro(labelOf.callNumber || 'Call number', result ? callNumberOf(fields, config) : cur.shelf)}
                {ro(labelOf.rfid || 'RFID tag ID', cur.rfid)}
              </div>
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
              <div className="row" style={{ justifyContent: 'flex-end', marginTop: 'auto', paddingTop: 20 }}>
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
