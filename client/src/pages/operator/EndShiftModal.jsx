import { useState } from 'react';
import { api, userId, useApi } from '../../api.js';
import { IconPower, IconUndo } from '../../components/Icons.jsx';

export default function EndShiftModal({ data, onClose, onEnded }) {
  const d = data;
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Earned today on the operator's own pay terms (same sums as the admin's Contractor payment)
  const { data: pay } = useApi(`/operator/${userId()}/earned-today`);

  const end = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const r = await api.post(`/operator/${userId()}/end-shift`, { note });
      onEnded?.(`Your shift ended at ${r.logout}. Your working time is saved.`);
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };

  if (!d) return null;
  return (
    <div className="overlay">
      <div className="modal">
        <h2>End your shift?</h2>
        <div className="small muted" style={{ marginTop: 4 }}>Your logout time is recorded as your end time. Here is your day.</div>
        <div className="grid g3" style={{ gap: 7, marginTop: 12 }}>
          <Mini k="Logged in" v={d.loggedIn} s={d.late} />
          <Mini k="Logging out" v={d.logout} s={d.leftEarlyBy ? `${d.shiftEnds} · ${d.leftEarlyBy} early` : d.shiftEnds} red={!!d.leftEarlyBy} />
          <Mini k="Time entering" v={d.entering} s={d.breaks} />
          <Mini k="Records saved" v={d.saved} s={`target ${d.target}`} />
          <Mini k="Error-free" v={d.saved ? `${d.rft}%` : '—'} s={`goal ${d.goal}%`} red={d.saved > 0 && d.rft < d.goal} />
          <Mini k="Earned today" v={pay ? pay.earned : '…'} s={pay?.note || `${d.acceptedSoFar} accepted so far`} />
        </div>
        {d.stillBack > 0 && (
          <div className="row" style={{ alignItems: 'flex-start', background: 'var(--amber-soft)', borderRadius: 7, padding: '9px 11px', marginTop: 8, fontSize: 11.5, lineHeight: 1.45 }}>
            <span className="amber" style={{ marginTop: 1 }}><IconUndo size={13} /></span>
            <span><b>{d.stillBack} record{d.stillBack > 1 ? 's are' : ' is'} still sent back to you.</b> They stay on your list for tomorrow and are not paid until accepted.</span>
          </div>
        )}
        <div className="fld" style={{ marginTop: 12 }}>
          <label>Note for the supervisor (optional)</label>
          <textarea maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="For example: books kept aside, problems with the scanner" style={{ height: 42, padding: '8px 10px', resize: 'vertical' }} />
        </div>
        {error && <div className="login-error">{error}</div>}
        <div className="row" style={{ justifyContent: 'flex-end', marginTop: 10, flexWrap: 'wrap' }}>
          <button className="btn btn-lg" onClick={onClose} disabled={busy}>Keep working</button>
          <button className="btn btn-primary btn-lg" onClick={end} disabled={busy}><IconPower size={13} /> {busy ? 'Ending…' : `End shift now (${d.logout})`}</button>
        </div>
      </div>
    </div>
  );
}

const Mini = ({ k, v, s, red }) => (
  <div className="mini"><div className="k">{k}</div><div className={`v ${red ? 'red' : ''}`}>{v}</div><div className="s">{s}</div></div>
);
