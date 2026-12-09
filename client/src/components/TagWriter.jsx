import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { AGENT_MISSING, AGENT_SETUP_URL, useReaderStatus, writeTag } from '../readerAgent.js';

const TYPE_TEXT = { classic1k: 'MIFARE Classic 1K', classic4k: 'MIFARE Classic 4K', ultralight: 'MIFARE Ultralight / NTAG', iso15693: 'ISO 15693', pages: 'tag' };
const spaced = (t) => String(t || '').replace(/(.{4})(?=.)/g, '$1 ');

/*
 * Writes each book's accession number to its RFID tag, and makes that tag the book's tag.
 *
 * items: [{ key, acc, title, copy, copies, expect }]
 *   expect = the tag read for this copy when it was saved: only that tag is written for it.
 *   expect empty = any new tag placed on the reader becomes this book's tag (My records > Tag).
 *
 * The operator places a tag on the reader; the server checks it may go on the book, the reader agent writes the
 * accession number and reads it back, and the server links the tag to the record.
 */
export default function TagWriter({ items, heading = 'Write accession to tag', onClose, onDone }) {
  const reader = useReaderStatus();
  const [done, setDone] = useState({}); // key -> { tag, type, replaced }
  const [st, setSt] = useState({ step: 'wait', msg: '' }); // wait | working | error
  const tried = useRef(null); // the tag last tried, so the same tag is not tried again by itself
  const busy = useRef(false);
  const left = items.filter((it) => !done[it.key]);
  const allDone = left.length === 0;

  /** Which book this tag is for: the copy it was read for, else the next book without an expected tag. */
  const itemFor = (uid) => left.find((it) => it.expect === uid) || left.find((it) => !it.expect && !items.some((o) => o.expect === uid));

  const run = async (uid) => {
    if (busy.current) return;
    tried.current = uid;
    // A tag written a moment ago for another copy must not get this copy's number too
    const usedFor = items.find((o) => done[o.key]?.tag === uid);
    if (usedFor) { setSt({ step: 'wait', msg: `This tag already has ${usedFor.acc}. Take it off and place the next copy's tag.` }); return; }
    const it = itemFor(uid);
    if (!it) {
      if (items.some((o) => o.expect === uid && done[o.key])) { setSt({ step: 'wait', msg: `Tag ${spaced(uid)} is already written. Place the next one.` }); return; }
      setSt({ step: 'error', msg: `Tag ${spaced(uid)} is not the tag read for ${items.length > 1 ? 'these copies' : 'this book'}. Place the right tag.` });
      return;
    }
    busy.current = true;
    try {
      setSt({ step: 'working', msg: 'Checking the tag…' });
      const chk = await api.get(`/records/${it.key}/tag-check?tag=${encodeURIComponent(uid)}`);
      // A tag that still has another book's number is reused: the new number is written over it
      const over = chk.takesFrom?.acc ? `This tag had accession ${chk.takesFrom.acc}. ` : '';
      setSt({ step: 'working', msg: `${over}Writing ${chk.accession} to the tag. Keep it still on the reader…` });
      const w = await writeTag(uid, chk.accession);
      const saved = await api.post(`/records/${it.key}/tag-written`, { tag: uid });
      setDone((d) => ({ ...d, [it.key]: { tag: uid, type: w.type, model: w.model, replaced: saved.replaced, takenFrom: saved.takenFrom || [] } }));
      setSt({ step: 'wait', msg: '' });
      onDone?.();
    } catch (e) {
      setSt({ step: 'error', msg: e.message });
    } finally { busy.current = false; }
  };

  // A tag placed on the reader (or already lying there) is written at once
  const uid = reader.card?.uid || null;
  useEffect(() => {
    if (!uid) { tried.current = null; if (st.step === 'error') setSt({ step: 'wait', msg: '' }); return; }
    if (allDone || uid === tried.current) return;
    run(uid);
  }, [uid, allDone]); // eslint-disable-line react-hooks/exhaustive-deps

  // All written: stays open long enough to read the result, then closes by itself (Done closes it at once)
  const CLOSE_AFTER = items.length > 1 ? 8 : 6; // seconds
  const [closeIn, setCloseIn] = useState(null);
  useEffect(() => {
    if (!allDone) { setCloseIn(null); return undefined; }
    setCloseIn(CLOSE_AFTER);
    const t = setInterval(() => setCloseIn((s) => (s > 1 ? s - 1 : 0)), 1000);
    return () => clearInterval(t);
  }, [allDone]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (closeIn === 0) onClose(); }, [closeIn]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !busy.current) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const noReader = reader.agent === 'missing' ? AGENT_MISSING
    : reader.agent === 'running' && !reader.online ? 'No RFID reader is plugged in. Connect the reader to this PC.' : null;
  const next = left[0];
  const one = items.length === 1 ? items[0] : null;
  const box = allDone ? 'done' : noReader ? 'error' : st.step;
  const d1 = one && done[one.key];

  return (
    <div className="overlay">
      <div className="modal tag-writer" role="dialog" aria-modal="true" aria-labelledby="tw-title">
        <h2 id="tw-title">{heading}</h2>
        {one && (
          <div className="small muted" style={{ marginTop: 4 }}>
            <b className="mono" style={{ color: 'var(--ink, #111)' }}>{one.acc}</b> · {one.title || '(untitled)'}
            {one.copies > 1 ? ` · copy ${one.copy} of ${one.copies}` : ''}
          </div>
        )}

        <div className={`tw-box ${box}`}>
          <div className="tw-icon" aria-hidden="true">{box === 'done' ? '✓' : box === 'error' ? '!' : box === 'working' ? '…' : '⌁'}</div>
          <div role="status">
            {allDone
              ? <><b>{items.length > 1 ? `All ${items.length} tags written and checked.` : `Accession ${one.acc} written to tag ${spaced(d1.tag)} and checked.`}</b>
                {d1?.takenFrom?.length > 0 && <div className="small">The tag had accession {d1.takenFrom.join(', ')}. It is overwritten, and that record no longer has this tag.</div>}
                {d1?.replaced && <div className="small">This tag replaces the book's old tag {spaced(d1.replaced)}.</div>}
                {d1 && TYPE_TEXT[d1.type] && <div className="small muted">{TYPE_TEXT[d1.type]} tag{d1.model ? ` · ${d1.model} data model` : ' · plain text'}</div>}</>
              : noReader ? <><b>{noReader}</b>{reader.agent === 'missing' && <div><a className="btn btn-sm" style={{ marginTop: 6 }} href={AGENT_SETUP_URL} download>Download reader setup</a></div>}</>
                : st.step === 'working' ? <b>{st.msg}</b>
                  : st.step === 'error'
                    ? <><b>Not written.</b><div className="small">{st.msg}</div><div className="small muted">Fix this, or take the tag off and place it again.</div></>
                    : <><b>{next.expect ? `Place the tag of ${items.length > 1 ? `copy ${next.copy} (${next.acc})` : `accession ${next.acc}`} on the reader.` : 'Place the tag on the reader.'}</b>
                      <div className="small muted">{st.msg || 'The accession number is written as soon as the reader finds the tag.'}</div></>}
          </div>
        </div>

        {items.length > 1 && (
          <div className="table-scroll"><table className="table tw-list">
            <tbody>
              {items.map((it) => (
                <tr key={it.key} className={next?.key === it.key && !allDone ? 'next' : ''}>
                  <td className="muted">Copy {it.copy}</td>
                  <td className="mono bold">{it.acc}</td>
                  <td className="mono muted">{spaced(done[it.key]?.tag || it.expect) || 'any new tag'}</td>
                  <td className="r">{done[it.key] ? <span className="green bold" title={done[it.key].takenFrom?.length ? `Overwrote ${done[it.key].takenFrom.join(', ')}` : undefined}>✓ Written{done[it.key].takenFrom?.length ? ` (was ${done[it.key].takenFrom.join(', ')})` : ''}</span> : <span className="muted">Waiting</span>}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}

        <div className="row" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
          {st.step === 'error' && uid && !allDone && <button className="btn" onClick={() => { tried.current = null; run(uid); }}>Try again</button>}
          <button className={`btn ${allDone ? 'btn-primary' : ''}`} onClick={onClose} disabled={st.step === 'working'}>
            {allDone ? `Done${closeIn ? ` (closes in ${closeIn} s)` : ''}` : items.length > 1 && Object.keys(done).length ? 'Finish later' : 'Skip'}
          </button>
        </div>
        {!allDone && items.some((it) => it.expect) && <div className="tiny muted" style={{ marginTop: 6 }}>Skipped tags can be written later from My records → Tag.</div>}
      </div>
    </div>
  );
}
