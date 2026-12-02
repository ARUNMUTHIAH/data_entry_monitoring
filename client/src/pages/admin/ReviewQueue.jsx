import { useEffect, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { api, useApi } from '../../api.js';
import { Topbar } from '../../components/AdminLayout.jsx';
import { DownloadLink, Loading, Pill, SecureImg, useToast } from '../../components/ui.jsx';

export default function ReviewQueue() {
  const [type, setType] = useState('all');
  const { data, error, reload } = useApi(`/admin/review-queue?type=${type}`);
  const { reloadProject } = useOutletContext();
  const toast = useToast();
  const [checked, setChecked] = useState(new Set());
  const [open, setOpen] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (data?.items?.length && !data.items.find((i) => i.key === open)) setOpen(data.items[0].key);
  }, [data, open]);

  if (!data) return <><Topbar title="Review queue" /><Loading error={error} /></>;
  const cur = data.items.find((i) => i.key === open);

  const toggle = (key) => setChecked((s) => { const n = new Set(s); n.has(key) ? n.delete(key) : n.add(key); return n; });
  const decide = async (keys, action) => {
    if (!keys.length || busy) return;
    let note;
    if (action === 'sendback') {
      note = window.prompt(`Note for the operator (${keys.length} record${keys.length > 1 ? 's' : ''}). Say what to check in the book:`, keys.length === 1 && cur ? `${cur.ruleTitle}${cur.suggested && cur.suggested !== '—' ? ` Suggested: ${cur.suggested}.` : ''}` : '');
      if (note === null) return;
      if (note.length > 1000) { toast.error(`The note has ${note.length} characters; at most 1000 are allowed. Make it shorter.`, { title: 'Note too long' }); return; }
    }
    if (keys.length > 500) { toast.error('Choose at most 500 records at a time.', { title: 'Too many records' }); return; }
    setBusy(true);
    try {
      const r = await api.post('/admin/review/decide', { keys, action, note, type });
      const word = { apply: 'Suggestion applied and accepted', accept: 'Accepted as entered', sendback: 'Sent back' }[action];
      const n = r.decided.length;
      if (n) toast.success(`${n} record${n === 1 ? '' : 's'} ${action === 'sendback' ? 'sent back to the operator' : action === 'apply' ? 'corrected and accepted' : 'accepted'}.`, { title: word });
      if (r.skipped?.length) toast.warning(`${r.skipped.length} record${r.skipped.length === 1 ? ' was' : 's were'} already decided by someone else: ${r.skipped.join(', ')}.`, { title: 'Already decided' });
      setChecked(new Set());
      await reload();
      reloadProject?.();
    } catch (e) { toast.error(e.message, { title: 'Decision not saved' }); } finally { setBusy(false); }
  };

  return (
    <>
      <Topbar title="Review queue" />
      <div className="page">
        <div className="between" style={{ flexWrap: 'wrap' }}>
          <div className="tabs-pill">
            {data.tabs.map((t) => (
              <button key={t.key} className={t.key === type ? 'on' : ''} onClick={() => setType(t.key)}>{t.label} <b>{t.count}</b></button>
            ))}
          </div>
          <div className="row">
            <span className="small muted">{checked.size} selected</span>
            <button className="btn btn-sm" style={{ height: 28 }} disabled={!checked.size || busy} onClick={() => decide([...checked], 'accept')}>Accept selected</button>
            <button className="btn btn-sm" style={{ height: 28 }} disabled={!checked.size || busy} onClick={() => decide([...checked], 'sendback')}>Send back selected</button>
          </div>
        </div>

        <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 1.25fr) minmax(0, 1fr)', alignItems: 'stretch' }}>
          <div className="card" style={{ padding: '8px 10px' }}>
            <div className="table-scroll"><table className="table">
              <thead><tr><th style={{ width: 24 }} /><th>Title</th><th>Accession</th><th>Operator</th><th>Why flagged</th><th>Saved</th></tr></thead>
              <tbody>
                {data.items.map((r) => (
                  <tr key={r.key} className={`clickable ${r.key === open ? 'hl' : ''}`} onClick={() => setOpen(r.key)}>
                    <td onClick={(e) => e.stopPropagation()}><input type="checkbox" className="check" checked={checked.has(r.key)} onChange={() => toggle(r.key)} /></td>
                    <td className="bold" style={{ maxWidth: 150 }}>{r.title}</td>
                    <td className="mono muted">{r.acc || 'none yet'}</td>
                    <td>{r.operator}</td>
                    <td><Pill tone={r.tone}>{r.flag}</Pill></td>
                    <td className={r.oldDays > 2 ? 'red' : 'muted'} style={{ whiteSpace: 'nowrap' }}>{r.saved}</td>
                  </tr>
                ))}
                {data.items.length === 0 && <tr><td colSpan={6} className="muted center" style={{ padding: 30 }}>Nothing waiting in this group.</td></tr>}
              </tbody>
            </table></div>
            <div className="tiny muted" style={{ padding: '8px 8px 4px', lineHeight: 1.5 }}>Oldest first. Records waiting more than 2 days turn red. Spot check samples are clean records picked at random for a human look.</div>
          </div>

          {cur ? (
            <div className="card" style={{ display: 'flex', flexDirection: 'column' }}>
              <div className="between" style={{ alignItems: 'flex-start' }}>
                <div className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
                  {cur.coverImageId
                    ? <DownloadLink url={`/api/images/${cur.coverImageId}`} newTab title="Open the book image"><SecureImg className="rq-cover" src={`/api/images/${cur.coverImageId}`} alt="Book cover" /></DownloadLink>
                    : <span className="rq-cover none">No image</span>}
                  <div>
                  <div style={{ fontSize: 15, fontWeight: 600 }}>{cur.title}</div>
                  <div className="tiny muted" style={{ marginTop: 2 }}>{cur.acc ? `Accession ${cur.acc}` : 'No accession yet'} · {cur.operator} · saved {cur.saved}</div>
                  </div>
                </div>
                <Pill tone={cur.tone}>{cur.flag}</Pill>
              </div>
              <div className="grid g2" style={{ gap: 7, marginTop: 12 }}>
                {Object.entries(cur.fields).map(([k, v]) => {
                  const doubt = cur.doubt && k === cur.doubt;
                  return (
                    <div key={k} className={`field-box ${doubt ? 'doubt' : ''}`}>
                      <div className="between"><span className="k">{k}</span>{doubt && <span className="tiny red bold">In doubt</span>}</div>
                      <div className="v">{v || '—'}</div>
                    </div>
                  );
                })}
              </div>
              <div className="beige" style={{ marginTop: 10 }}>
                <div className="row"><span className={cur.ruleKind === 'AI' ? 'tag-ai' : 'tag-rule'}>{cur.ruleKind}</span><b style={{ fontSize: 12.5 }}>{cur.ruleTitle}</b></div>
                <div className="tiny" style={{ marginTop: 6, lineHeight: 1.55, color: '#333' }}>{cur.reason}</div>
                <div className="grid g2" style={{ gap: 7, marginTop: 8 }}>
                  <div className="field-box" style={{ background: '#fff' }}><div className="k">Entered</div><div className="v red mono" style={{ fontSize: 14 }}>{cur.entered}</div></div>
                  <div className="field-box" style={{ background: '#fff' }}><div className="k">Suggested</div><div className="v green mono" style={{ fontSize: 14 }}>{cur.suggested}</div></div>
                </div>
              </div>
              <div style={{ marginTop: 'auto', paddingTop: 16 }}>
                <div className="row" style={{ flexWrap: 'wrap' }}>
                  {cur.canApply && <button className="btn btn-primary" disabled={busy} onClick={() => decide([cur.key], 'apply')}>Apply suggestion and accept</button>}
                  <button className={cur.canApply ? 'btn' : 'btn btn-primary'} disabled={busy} onClick={() => decide([cur.key], 'accept')}>Accept as entered</button>
                  <button className="btn" disabled={busy} onClick={() => decide([cur.key], 'sendback')}>Send back to {cur.operator.split(' ')[0]}</button>
                </div>
                <div className="tiny muted" style={{ marginTop: 10 }}>Each decision is logged against the operator and the reviewer. A record counts for payment only after it is accepted here.</div>
              </div>
            </div>
          ) : <div className="card muted">Select a record.</div>}
        </div>
      </div>
    </>
  );
}
