import { useEffect, useMemo, useState } from 'react';
import { api, useApi } from '../../api.js';
import { Topbar } from '../../components/AdminLayout.jsx';
import { DownloadLink, Loading, Pill, SecureImg, noEnterSave, useToast } from '../../components/ui.jsx';
import { shrinkPhoto } from '../../components/BookImage.jsx';
import { PASSWORD_RULES, passwordProblem, passwordScore } from '../../../../shared/password.js';

const STATUS = { active: ['green', 'Active'], pending: ['amber', 'Pending'], disabled: ['gray', 'Disabled'] };
const DOC_ACCEPT = 'image/jpeg,image/png,image/webp,application/pdf';
const DOC_MAX = 5 * 1024 * 1024;
/**
 * Mobile number input: digits only, at most 10. A pasted "+91 98765 43210" or "098765 43210" keeps the 10-digit number.
 */
const mobileDigits = (raw) => {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length > 10 && d.startsWith('91')) d = d.slice(2);
  else if (d.length > 10 && d.startsWith('0')) d = d.slice(1);
  return d.slice(0, 10);
};
const mobileInput = (onValue) => ({
  inputMode: 'numeric', autoComplete: 'tel', maxLength: 10, placeholder: '9876543210', pattern: '[6-9][0-9]{9}',
  // maxLength stops typing at 10; a paste of a longer number is cleaned first, then cut to 10
  onPaste: (e) => { e.preventDefault(); onValue(mobileDigits(e.clipboardData.getData('text'))); },
  onChange: (e) => onValue(mobileDigits(e.target.value)),
});
const mobileError = (m) => (!m ? 'Mobile number is mandatory.' : m.length < 10 ? `Enter all 10 digits (${m.length} typed).` : !/^[6-9]/.test(m) ? 'A mobile number starts with 6, 7, 8 or 9.' : null);

const fmtMobile = (m) => (m && m.length === 10 ? `${m.slice(0, 5)} ${m.slice(5)}` : m || '—');
const fileSize = (b) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const proofUrl = (id) => `/api/admin/operators/${id}/address-proof`;
// Photos: ?v=<upload time> so a new photo is not hidden by the browser cache
const opPhotoUrl = (o) => (o?.photo ? `/api/admin/operators/${o.id}/photo?v=${o.photo.v}` : null);
const kPhotoUrl = (c) => (c?.photo ? `/api/admin/contractors/${c.id}/photo?v=${c.photo.v}` : null);

/** Round photo, or the initials when there is none. */
function Avatar({ src, name, size = 34 }) {
  const [broken, setBroken] = useState(false);
  // A new picture (e.g. one just chosen) is tried again even if the one before could not be shown
  useEffect(() => { setBroken(false); }, [src]);
  const initials = String(name || '?').split(/\s+/).map((x) => x[0]).join('').slice(0, 2).toUpperCase();
  return src && !broken
    ? <SecureImg className="person-photo" src={src} alt={`Photo of ${name}`} style={{ width: size, height: size }} onError={() => setBroken(true)} />
    : <span className="person-photo none" style={{ width: size, height: size, fontSize: size * 0.36 }} aria-hidden="true">{initials}</span>;
}

/**
 * Optional photo on the forms. value: null (keep as is) | { data, type } (new photo) | 'remove'.
 * The picture is made a small JPEG (600 px) in the browser before it is sent.
 */
function PhotoField({ current, name, value, onChange }) {
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState(''); // name of the file just chosen, shown so it is clear the photo was taken
  const pick = async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    // Some phones (camera apps, Google Photos) give the file no type: accept it when the name looks like a photo
    if (f.type ? !/^image\//.test(f.type) : !/\.(jpe?g|png|webp|heic|heif|gif|bmp)$/i.test(f.name || '')) { setErr('Choose a photo (JPG or PNG).'); return; }
    if (f.size > 20 * 1024 * 1024) { setErr('This photo is over 20 MB. Take a smaller one.'); return; }
    setBusy(true); setErr('');
    try { onChange({ data: await shrinkPhoto(f, 600), type: 'image/jpeg' }); setPicked(f.name || 'camera photo'); } catch (x) {
      setErr(/heic|heif/i.test(f.type || f.name || '') ? 'This phone saved the photo as HEIC, which the browser cannot open. Set the camera to "Most compatible" (JPG), or choose a JPG.' : x.message);
    } finally { setBusy(false); }
  };
  const shown = value && value !== 'remove' ? value.data : value === 'remove' ? null : current;
  const isNew = !!(value && value !== 'remove');
  return (
    <div className="fld" style={{ marginBottom: 10 }}>
      <label><span>Photo <span className="muted">(optional)</span></span></label>
      <div className="photo-field">
        <Avatar src={shown} name={name} size={64} />
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <label className="btn btn-sm" style={{ cursor: 'pointer' }}>
            {busy ? 'Preparing…' : shown ? 'Change photo' : 'Choose photo'}
            <input type="file" accept="image/*" onChange={pick} style={{ display: 'none' }} disabled={busy} />
          </label>
          {value && <button type="button" className="btn btn-sm btn-ghost" onClick={() => { onChange(null); setPicked(''); }}>Undo</button>}
          {!value && current && <button type="button" className="btn btn-sm btn-ghost" onClick={() => onChange('remove')}>Remove</button>}
        </div>
      </div>
      {err ? <div className="msg" style={{ color: 'var(--red)' }}>{err}</div>
        : <div className="msg help">{value === 'remove' ? 'The photo will be removed when you save.' : isNew ? <><b className="green">✓ Photo selected</b>{picked ? ` (${picked})` : ''}. It is saved when you save.</> : 'A face photo helps to recognise the person.'}</div>}
    </div>
  );
}
/** What to send for the photo: { photo } (new), { removePhoto: true }, or nothing (keep). */
const photoBody = (value) => (value && value !== 'remove' ? { photo: value } : value === 'remove' ? { removePhoto: true } : {});

export default function Operators() {
  const [tab, setTab] = useState('operators');
  const tabs = (
    <div className="tabs-pill" style={{ marginLeft: 16 }}>
      <button className={tab === 'operators' ? 'on' : ''} onClick={() => setTab('operators')}>Operators</button>
      <button className={tab === 'contractors' ? 'on' : ''} onClick={() => setTab('contractors')}>Contractors</button>
    </div>
  );
  if (tab === 'contractors') return <><Topbar title="Operators">{tabs}</Topbar><Contractors /></>;
  return <OperatorList tabs={tabs} />;
}

function OperatorList({ tabs }) {
  const { data, error, reload } = useApi('/admin/operators');
  const toast = useToast();
  const [q, setQ] = useState('');
  const [show, setShow] = useState('all');
  const [editing, setEditing] = useState(null); // null | 'new' | operator

  const rows = useMemo(() => {
    const k = q.trim().toLowerCase();
    return (data?.operators || [])
      .filter((o) => show === 'all' || o.status === show)
      .filter((o) => !k || [o.name, o.id, o.username, o.mobile, o.pc, o.basis?.contractor, o.basis?.referredBy, o.basis?.workRoleLabel].some((v) => String(v || '').toLowerCase().includes(k)));
  }, [data, q, show]);

  if (!data) return <><Topbar title="Operators">{tabs}</Topbar><Loading error={error} /></>;
  const count = (st) => data.operators.filter((o) => st === 'all' || o.status === st).length;

  const setStatus = async (o, status) => {
    if (status === 'disabled' && !window.confirm(`Disable ${o.name}'s login? They are logged out at once.`)) return;
    try {
      await api.put(`/admin/operators/${o.id}`, { status });
      toast.success(status === 'active' ? `${o.name} can log in now.` : `${o.name} can no longer log in.`, { title: status === 'active' ? 'Login activated' : 'Login disabled' });
      reload();
    } catch (e) { toast.error(e.message, { title: 'Not changed' }); }
  };

  return (
    <>
      <Topbar title="Operators">{tabs}</Topbar>
      <div className="page">
        <div className="card">
          <div className="between" style={{ marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
            <div className="tabs-pill">
              {[['all', 'All'], ['active', 'Active'], ['pending', 'Pending'], ['disabled', 'Disabled']].map(([k, l]) => (
                <button key={k} className={show === k ? 'on' : ''} onClick={() => setShow(k)}>{l} <b>{count(k)}</b></button>
              ))}
            </div>
            <div className="row" style={{ gap: 8 }}>
              <input className="search-input" placeholder="Search name, ID, mobile, username" value={q} onChange={(e) => setQ(e.target.value)} />
              <button className="btn btn-primary" onClick={() => setEditing('new')}>+ Create operator</button>
            </div>
          </div>
          <div className="table-scroll"><table className="table">
            <thead>
              <tr><th>Operator</th><th>Mobile</th><th>Login</th><th>Referred by / pay</th><th>Address proof</th><th>Status</th><th className="r">Records</th><th /></tr>
            </thead>
            <tbody>
              {data.operators.length === 0 && (
                <tr><td colSpan={8}><div className="empty-note">No operators yet. Use <b>Create operator</b> to add the first one.</div></td></tr>
              )}
              {data.operators.length > 0 && rows.length === 0 && <tr><td colSpan={8} className="muted">No operators match.</td></tr>}
              {rows.map((o) => (
                <tr key={o.id} className={o.status === 'disabled' ? 'fb-hidden' : ''}>
                  <td>
                    <div className="row" style={{ gap: 10 }}>
                      <Avatar src={opPhotoUrl(o)} name={o.name} />
                      <div>
                        <div className="bold">{o.name}</div>
                        <div className="tiny muted mono">{o.id} · added {o.added} · last login {o.lastLogin}</div>
                        {o.address && <div className="tiny muted" style={{ maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={o.address}>{o.address}</div>}
                      </div>
                    </div>
                  </td>
                  <td className="mono">{fmtMobile(o.mobile)}{o.mobile && !/^[6-9]\d{9}$/.test(o.mobile) && <div className="tiny" style={{ color: 'var(--amber)', fontFamily: 'var(--font)' }}>not valid, edit to fix</div>}</td>
                  <td className="mono">{o.username}</td>
                  <td><div className="small">{o.basis?.label || '—'}{o.basis?.workRole && o.basis.workRole !== 'entry' && <> <Pill tone="amber">{o.basis.workRoleLabel}</Pill></>}</div><div className="tiny muted">{o.basis?.terms?.label === 'Not set' ? (o.basis?.engagement === 'staff' ? 'On payroll' : 'Pay not set') : `${o.basis?.terms?.label}${o.basis?.terms?.from === 'contractor' ? ' (contractor terms)' : ''}`}</div></td>
                  <td>{o.addressProof ? <DownloadLink className="link-btn" url={proofUrl(o.id)} newTab>View ({o.addressProof.type === 'application/pdf' ? 'PDF' : 'photo'})</DownloadLink> : <span className="muted">Not given</span>}</td>
                  <td><Pill tone={STATUS[o.status][0]}>{STATUS[o.status][1]}</Pill></td>
                  <td className="r">{o.records}</td>
                  <td className="r" style={{ whiteSpace: 'nowrap' }}>
                    <button className="btn btn-sm" onClick={() => setEditing(o)}>Edit</button>
                    {o.status !== 'active'
                      ? <button className="btn btn-sm btn-ghost" onClick={() => setStatus(o, 'active')}>Activate</button>
                      : <button className="btn btn-sm btn-ghost" onClick={() => setStatus(o, 'disabled')}>Disable</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
          <div className="tiny muted" style={{ marginTop: 10 }}>A new operator can log in as soon as you save. Use Disable to stop a login. Operators log in with their username and password.</div>
        </div>
      </div>
      {editing && (
        <OperatorForm
          op={editing === 'new' ? null : editing}
          computers={data.computers}
          contractors={data.contractors}
          payTypes={data.payTypes}
          standardRates={data.standardRates || {}}
          engagements={data.engagements}
          workRoles={data.workRoles || []}
          onClose={() => setEditing(null)}
          onSaved={(msg, title) => { setEditing(null); toast.success(msg, { title }); reload(); }}
        />
      )}
    </>
  );
}

/** Create or edit one operator. Mandatory: name, mobile, and (when creating) username and password. */
function OperatorForm({ op, computers, contractors = [], payTypes = [], standardRates = {}, engagements = [], workRoles = [], onClose, onSaved }) {
  const isNew = !op;
  const b = op?.basis || {};
  const [v, setV] = useState({
    name: op?.name || '', mobile: mobileDigits(op?.mobile), username: op?.username || '', password: '', pc: op?.pc || '', active: true /* a new login works at once */, address: op?.address || '',
    engagement: b.engagement || 'contractor', referredBy: b.referredByList?.length ? [...b.referredByList] : b.referredBy ? String(b.referredBy).split(';').map((x) => x.trim()).filter(Boolean) : [''], workRole: b.workRole || 'entry', contractorId: b.contractorId ? String(b.contractorId) : '', payType: b.payType || '', payRate: b.payRate === '' || b.payRate == null ? '' : String(b.payRate),
  });
  const [proof, setProof] = useState(null); // { name, type, size, data } picked now
  const [removeProof, setRemoveProof] = useState(false);
  const [photo, setPhoto] = useState(null); // null = keep | { data, type } | 'remove'
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState('');
  const set = (k) => (e) => { setV({ ...v, [k]: e.target.value }); setErrors({ ...errors, [k]: null }); };

  // The same rules as the server, so mistakes show before saving
  const check = () => {
    const e = {};
    if (!v.name.trim()) e.name = 'Enter the full name.';
    const mErr = mobileError(v.mobile);
    if (mErr) e.mobile = mErr;
    if (isNew) {
      if (!/^[a-z][a-z0-9._-]{2,29}$/.test(v.username.trim().toLowerCase())) e.username = '3 to 30 small letters or digits, starting with a letter.';
      const pp = passwordProblem(v.password, v.username.trim());
      if (pp) e.password = v.password ? pp : 'Enter a password.';
    } else if (v.password) { const pp = passwordProblem(v.password); if (pp) e.password = `${pp} Or leave it empty to keep the old one.`; }
    // Empty rate = the standard rate (Contractor payment > Standard rates)
    if (v.payType && v.payRate === '' && !(standardRates[v.payType] > 0)) e.payRate = 'No standard rate for this yet. Enter a rate, or set it in Contractor payment > Standard rates.';
    else if (v.payType && v.payRate !== '' && !(Number(v.payRate) > 0)) e.payRate = v.payType === 'project' ? 'Enter the amount for the whole project.' : 'Enter the rate in rupees.';
    if (!v.payType && ['freelance', 'referral'].includes(v.engagement)) e.payType = 'Choose how this person is paid.';
    if (v.engagement === 'referral') {
      const names = v.referredBy.map((x) => x.trim()).filter(Boolean);
      const low = names.map((x) => x.toLowerCase());
      if (!names.length) e.referredBy = 'Enter the office staff member who referred this person.';
      else if (low.some((x, i) => low.indexOf(x) !== i)) e.referredBy = 'The same staff member is entered twice.';
      else if (names.join('; ').length > 255) e.referredBy = 'The names are too long together. Shorten them.';
    }
    setErrors(e);
    return !Object.keys(e).length;
  };

  const pickFile = (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    if (!DOC_ACCEPT.split(',').includes(f.type)) { setErrors({ ...errors, proof: 'Choose a photo (JPG, PNG) or a PDF.' }); return; }
    if (f.size > DOC_MAX) { setErrors({ ...errors, proof: `This file is ${fileSize(f.size)}. The limit is 5 MB.` }); return; }
    const reader = new FileReader();
    reader.onload = () => { setProof({ name: f.name, type: f.type, size: f.size, data: String(reader.result) }); setRemoveProof(false); setErrors({ ...errors, proof: null }); };
    reader.onerror = () => setErrors({ ...errors, proof: 'The file could not be read. Try again.' });
    reader.readAsDataURL(f);
  };

  const save = async (e) => {
    e.preventDefault();
    setServerError('');
    if (!check()) return;
    setBusy(true);
    try {
      if (isNew) {
        await api.post('/admin/operators', { ...v, username: v.username.trim().toLowerCase(), contractorId: v.engagement === 'contractor' ? v.contractorId : '', referredBy: v.engagement === 'referral' ? v.referredBy.map((x) => x.trim()).filter(Boolean) : '', addressProof: proof, ...photoBody(photo) });
        onSaved(`${v.name} can log in now as "${v.username.trim().toLowerCase()}".`, 'Operator created');
      } else {
        const body = { name: v.name, mobile: v.mobile, pc: v.pc, engagement: v.engagement, contractorId: v.engagement === 'contractor' ? v.contractorId : '', referredBy: v.engagement === 'referral' ? v.referredBy.map((x) => x.trim()).filter(Boolean) : '', workRole: v.workRole, payType: v.payType, payRate: v.payRate, address: v.address, ...photoBody(photo) };
        if (v.password) body.password = v.password;
        if (proof) body.addressProof = proof; else if (removeProof) body.removeAddressProof = true;
        await api.put(`/admin/operators/${op.id}`, body);
        onSaved(v.password ? `${v.name}'s details are saved. The new password works from the next login.` : `${v.name}'s details are saved.`, 'Operator updated');
      }
    } catch (x) { setServerError(x.message); } finally { setBusy(false); }
  };

  const field = (k, label, extra = {}, hint) => (
    <div className={`fld ${errors[k] ? 'red' : ''}`} style={{ marginBottom: 10 }}>
      <label htmlFor={`op-${k}`}><span>{label}</span></label>
      <input id={`op-${k}`} value={v[k]} onChange={set(k)} {...extra} />
      {errors[k] ? <div className="msg">{errors[k]}</div> : hint ? <div className="msg help">{hint}</div> : null}
    </div>
  );
  const current = !removeProof && !proof && op?.addressProof;

  return (
    <div className="overlay">
      <form className="modal modal-wide" onSubmit={save} onKeyDown={noEnterSave} noValidate>
        <div className="between"><h2>{isNew ? 'Create operator' : `Edit ${op.name}`}</h2><button type="button" className="btn btn-sm btn-ghost" onClick={onClose} aria-label="Close">✕</button></div>
        {!isNew && <div className="tiny muted mono" style={{ marginTop: 2 }}>{op.id} · login {op.username}</div>}

        <div className="modal-cols">
        <div className="modal-col">
        <div className="op-form-sec">Operator details</div>
        {field('name', <>Full name <span className="req">*</span></>, { autoFocus: true, maxLength: 120 })}
        {field('mobile', <>Mobile number <span className="req">*</span></>, mobileInput((val) => { setV((cur) => ({ ...cur, mobile: val })); setErrors((er) => ({ ...er, mobile: null })); }), '10 digits, numbers only.')}
        <div className="fld" style={{ marginBottom: 10 }}>
          <label htmlFor="op-address"><span>Address <span className="muted">(optional)</span></span></label>
          <textarea id="op-address" rows={2} value={v.address} onChange={set('address')} maxLength={400} placeholder="Door no., street, area, city, PIN" />
        </div>
        <PhotoField current={opPhotoUrl(op)} name={v.name || op?.name} value={photo} onChange={setPhoto} />

        <div className="fld" style={{ marginBottom: 10 }}>
          <label><span>Address proof <span className="muted">(optional)</span></span></label>
          <div className={`proof-box ${errors.proof ? 'bad' : ''}`}>
            {proof && <span className="small"><b>{proof.name}</b> <span className="muted">· {fileSize(proof.size)} · will be saved</span></span>}
            {current && <span className="small"><DownloadLink className="link-btn" style={{ fontSize: 12 }} url={proofUrl(op.id)} newTab>{op.addressProof.name}</DownloadLink> <span className="muted">· {fileSize(op.addressProof.size)} · uploaded {op.addressProof.uploaded}</span></span>}
            {!proof && !current && <span className="small muted">{removeProof ? 'Will be removed when you save.' : 'No file. Aadhaar, voter ID, ration card or a utility bill.'}</span>}
            <span className="row" style={{ gap: 6, marginLeft: 'auto' }}>
              <label className="btn btn-sm" style={{ cursor: 'pointer' }}>
                {proof || current ? 'Replace' : 'Choose file'}
                <input type="file" accept={DOC_ACCEPT} onChange={pickFile} style={{ display: 'none' }} />
              </label>
              {proof && <button type="button" className="btn btn-sm btn-ghost" onClick={() => setProof(null)}>Undo</button>}
              {current && <button type="button" className="btn btn-sm btn-ghost" onClick={() => setRemoveProof(true)}>Remove</button>}
              {removeProof && !proof && <button type="button" className="btn btn-sm btn-ghost" onClick={() => setRemoveProof(false)}>Keep it</button>}
            </span>
          </div>
          {errors.proof ? <div className="msg" style={{ color: 'var(--red)' }}>{errors.proof}</div> : <div className="msg help">Photo (JPG, PNG) or PDF, up to 5 MB.</div>}
        </div>

        <div className="op-form-sec">Login</div>
        {isNew
          ? field('username', <>Username <span className="req">*</span></>, { autoCapitalize: 'none', spellCheck: false, maxLength: 30, placeholder: 'e.g. ravi.k' }, 'Small letters, used to log in.')
          : <div className="small muted" style={{ marginBottom: 10 }}>Username <b className="mono">{op.username}</b> cannot be changed.</div>}
        <PasswordField
          label={isNew ? <>Password <span className="req">*</span></> : 'New password'}
          value={v.password} onChange={set('password')} error={errors.password}
          hint={isNew ? 'Give it to the operator privately.' : 'Leave empty to keep the current password.'} />

        </div>
        <div className="modal-col">
        <div className="op-form-sec">Referred by and pay</div>
        <div className="grid g2" style={{ gap: 10 }}>
          <div className="fld" style={{ marginBottom: 10 }}>
            <label htmlFor="op-eng"><span>Works as</span></label>
            <select id="op-eng" className="fld-select" value={v.engagement} onChange={(e) => { setV({ ...v, engagement: e.target.value }); setErrors({ ...errors, payType: null, referredBy: null }); }}>
              {engagements.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
            </select>
            {v.engagement === 'staff' && <div className="msg help">Company staff: pay terms are optional (salary is paid outside this app).</div>}
          </div>
          {v.engagement === 'referral' && (
            <div className={`fld ${errors.referredBy ? 'red' : ''}`} style={{ marginBottom: 10 }}>
              <label htmlFor="op-ref"><span>Referred by (office staff) <span className="req">*</span></span></label>
              {v.referredBy.map((name, i) => (
                <div key={i} className="row" style={{ gap: 6, marginBottom: 6 }}>
                  <input id={i === 0 ? 'op-ref' : `op-ref-${i + 1}`} autoComplete="off" maxLength={120} placeholder={i === 0 ? 'Name of the staff member' : 'Another staff member'} value={name} style={{ flex: 1 }}
                    aria-label={`Staff member ${i + 1}`}
                    onChange={(e) => { const list = [...v.referredBy]; list[i] = e.target.value; setV({ ...v, referredBy: list }); setErrors({ ...errors, referredBy: null }); }} />
                  {v.referredBy.length > 1 && (
                    <button type="button" className="btn btn-sm btn-ghost" aria-label={`Remove ${name || 'this staff member'}`} title="Remove"
                      onClick={() => setV({ ...v, referredBy: v.referredBy.filter((_, j) => j !== i) })}>✕</button>
                  )}
                </div>
              ))}
              {v.referredBy.length < 5 && (
                <button type="button" className="btn btn-sm" style={{ marginBottom: 4 }} disabled={!v.referredBy[v.referredBy.length - 1]?.trim()}
                  onClick={() => { setV({ ...v, referredBy: [...v.referredBy, ''] }); setTimeout(() => document.getElementById(`op-ref-${v.referredBy.length + 1}`)?.focus(), 0); }}>
                  + Add another staff member
                </button>
              )}
              {errors.referredBy ? <div className="msg">{errors.referredBy}</div> : <div className="msg help">Type the staff member's name. Use "+ Add another staff member" when more than one person referred them.</div>}
            </div>
          )}
          {v.engagement === 'contractor' && (
            <div className="fld" style={{ marginBottom: 10 }}>
              <label htmlFor="op-contractor"><span>Referred by contractor <span className="muted">(optional)</span></span></label>
              <select id="op-contractor" className="fld-select" value={v.contractorId} onChange={(e) => setV({ ...v, contractorId: e.target.value })}>
                <option value="">Not given</option>
                {contractors.filter((k) => k.status === 'active' || String(k.id) === v.contractorId).map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}
              </select>
              <div className="msg help">{contractors.length ? 'Add new contractors in the Contractors tab.' : 'No contractors yet. Add them in the Contractors tab.'}</div>
            </div>
          )}
        </div>
        <div className="fld" style={{ marginBottom: 10 }}>
          <label><span>Work done</span></label>
          <div className="seg" role="radiogroup" aria-label="Work done">
            {workRoles.map((r) => (
              <button type="button" key={r.key} role="radio" aria-checked={v.workRole === r.key} className={v.workRole === r.key ? 'on' : ''} onClick={() => setV({ ...v, workRole: r.key })}>{r.label}</button>
            ))}
          </div>
          <div className="msg help">For example, company staff who sometimes do the RFID tagging.</div>
        </div>
        <div className="grid g2" style={{ gap: 10 }}>
          <div className={`fld ${errors.payType ? 'red' : ''}`} style={{ marginBottom: 10 }}>
            <label htmlFor="op-paytype"><span>Payment basis <span className="muted">(optional)</span></span></label>
            <select id="op-paytype" className="fld-select" value={v.payType} onChange={(e) => { setV({ ...v, payType: e.target.value }); setErrors({ ...errors, payType: null, payRate: null }); }}>
              <option value="">{v.engagement === 'contractor' ? "Not set (use the contractor's terms)" : v.engagement === 'staff' ? 'Not set (on the payroll)' : 'Not set'}</option>
              {payTypes.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
            </select>
            {errors.payType ? <div className="msg">{errors.payType}</div> : v.payType && <div className="msg help">{payTypes.find((t) => t.key === v.payType)?.help}</div>}
          </div>
          {v.payType && (
            <div className={`fld ${errors.payRate ? 'red' : ''}`} style={{ marginBottom: 10 }}>
              <label htmlFor="op-rate"><span>{v.payType === 'project' ? 'Amount for the whole project (₹)' : `Rate per ${payTypes.find((t) => t.key === v.payType)?.unit} (₹)`}</span></label>
              <input id="op-rate" type="number" min="0" step="0.01" value={v.payRate} onChange={(e) => { setV({ ...v, payRate: e.target.value }); setErrors({ ...errors, payRate: null }); }} placeholder={standardRates[v.payType] > 0 ? String(standardRates[v.payType]) : v.payType === 'project' ? '15000' : v.payType === 'per_book' ? '0.50' : ''} />
              {errors.payRate ? <div className="msg">{errors.payRate}</div>
                : <div className="msg help">{v.engagement === 'contractor' && v.contractorId && contractors.find((k) => String(k.id) === String(v.contractorId))?.terms !== 'Not set'
                  ? `Leave empty to use the contractor's rate (${contractors.find((k) => String(k.id) === String(v.contractorId))?.terms}).`
                  : standardRates[v.payType] > 0 ? `Leave empty to use the standard rate ₹${standardRates[v.payType]}.` : 'No standard rate set for this yet.'}</div>}
            </div>
          )}
        </div>

        </div>
        </div>

        {serverError && <div className="login-error">{serverError}</div>}
        <div className="row" style={{ justifyContent: 'space-between', marginTop: 14 }}>
          <span className="tiny muted"><span className="req">*</span> mandatory</span>
          <span className="row" style={{ gap: 8 }}>
            <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : isNew ? 'Create operator' : 'Save changes'}</button>
          </span>
        </div>
      </form>
    </div>
  );
}

/* ===================================================================== Contractors */
const blankContractor = { name: '', phone: '', company: '', email: '', address: '', gstin: '', pan: '', bankAccount: '', ifsc: '', payType: '', payRate: '', notes: '', status: 'active' };

function Contractors() {
  const { data, error, reload } = useApi('/admin/contractors');
  const toast = useToast();
  const [editing, setEditing] = useState(null); // null | 'new' | contractor
  const [q, setQ] = useState('');
  if (!data) return <Loading error={error} />;
  const k = q.trim().toLowerCase();
  const rows = data.contractors.filter((c) => !k || [c.name, c.company, c.phone, c.email, c.gstin].some((x) => String(x || '').toLowerCase().includes(k)));
  return (
    <div className="page">
      <div className="card">
        <div className="between" style={{ marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
          <div className="small muted">Contractors who refer operators. Choose one when creating an operator.</div>
          <div className="row" style={{ gap: 8 }}>
            <input className="search-input" placeholder="Search name, company, mobile, GSTIN" value={q} onChange={(e) => setQ(e.target.value)} />
            <button className="btn btn-primary" onClick={() => setEditing('new')}>+ Create contractor</button>
          </div>
        </div>
        <div className="table-scroll"><table className="table">
          <thead><tr><th>Contractor</th><th>Mobile</th><th>Email</th><th>GSTIN / PAN</th><th>Bank</th><th>Pay terms</th><th className="r">Operators</th><th>Status</th><th /></tr></thead>
          <tbody>
            {data.contractors.length === 0 && <tr><td colSpan={9}><div className="empty-note">No contractors yet. Use <b>Create contractor</b> to add one.</div></td></tr>}
            {data.contractors.length > 0 && rows.length === 0 && <tr><td colSpan={9} className="muted">No contractors match.</td></tr>}
            {rows.map((c) => (
              <tr key={c.id} className={c.status === 'inactive' ? 'fb-hidden' : ''}>
                <td>
                  <div className="row" style={{ gap: 10 }}>
                    <Avatar src={kPhotoUrl(c)} name={c.name} />
                    <div><div className="bold">{c.name}</div><div className="tiny muted">{c.company || '—'}{c.address ? ` · ${c.address}` : ''}</div></div>
                  </div>
                </td>
                <td className="mono">{fmtMobile(c.phone)}</td>
                <td className="small">{c.email || '—'}</td>
                <td className="mono small">{c.gstin || '—'}<div className="tiny muted">{c.pan || ''}</div></td>
                <td className="mono small">{c.bankAccount ? `••${c.bankAccount.slice(-4)}` : '—'}<div className="tiny muted">{c.ifsc || ''}</div></td>
                <td className="small">{c.terms}</td>
                <td className="r">{c.people}</td>
                <td><Pill tone={c.status === 'active' ? 'green' : 'gray'}>{c.status === 'active' ? 'Active' : 'Inactive'}</Pill></td>
                <td className="r"><button className="btn btn-sm" onClick={() => setEditing(c)}>Edit</button></td>
              </tr>
            ))}
          </tbody>
        </table></div>
      </div>
      {editing && (
        <ContractorForm
          c={editing === 'new' ? null : editing}
          payTypes={data.payTypes}
          standardRates={data.standardRates || {}}
          onClose={() => setEditing(null)}
          onSaved={(msg, title) => { setEditing(null); toast.success(msg, { title }); reload(); }}
        />
      )}
    </div>
  );
}

/** Create or edit a contractor. Mandatory: name and mobile. Everything else is optional. */
function ContractorForm({ c, payTypes, standardRates = {}, onClose, onSaved }) {
  const isNew = !c;
  const [v, setV] = useState(c ? { ...blankContractor, ...c, payRate: c.payRate === '' ? '' : String(c.payRate) } : blankContractor);
  const [photo, setPhoto] = useState(null); // null = keep | { data, type } | 'remove'
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState('');
  const set = (k) => (e) => { setV({ ...v, [k]: e.target.value }); setErrors({ ...errors, [k]: null }); };

  const check = () => {
    const e = {};
    if (!v.name.trim()) e.name = 'Enter the contractor name.';
    const pErr = mobileError(v.phone);
    if (pErr) e.phone = pErr;
    if (v.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email.trim())) e.email = 'This email does not look right.';
    if (v.gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/.test(v.gstin.trim().toUpperCase())) e.gstin = '15 characters, for example 33ABCDE1234F1Z5.';
    if (v.pan && !/^[A-Z]{5}\d{4}[A-Z]$/.test(v.pan.trim().toUpperCase())) e.pan = 'Looks like ABCDE1234F.';
    if (v.bankAccount && !/^\d{6,18}$/.test(v.bankAccount.replace(/\s/g, ''))) e.bankAccount = '6 to 18 digits.';
    if (v.ifsc && !/^[A-Z]{4}0[A-Z\d]{6}$/.test(v.ifsc.trim().toUpperCase())) e.ifsc = 'Looks like SBIN0001234.';
    if (v.payType && !(Number(v.payRate) > 0)) e.payRate = 'Enter the rate, or leave the pay terms empty.';
    setErrors(e);
    return !Object.keys(e).length;
  };
  const save = async (e) => {
    e.preventDefault();
    setServerError('');
    if (!check()) return;
    setBusy(true);
    try {
      const { photo: _old, ...details } = v; // v.photo is the saved photo's info from the list, not something to send
      const body = { ...details, ...photoBody(photo) };
      if (isNew) await api.post('/admin/contractors', body); else await api.put(`/admin/contractors/${c.id}`, body);
      onSaved(isNew ? `${v.name} can now be chosen when creating an operator.` : `${v.name}'s details are saved.`, isNew ? 'Contractor created' : 'Contractor updated');
    } catch (x) { setServerError(x.message); } finally { setBusy(false); }
  };
  const field = (k, label, extra = {}) => (
    <div className={`fld ${errors[k] ? 'red' : ''}`} style={{ marginBottom: 10 }}>
      <label htmlFor={`k-${k}`}><span>{label}</span></label>
      <input id={`k-${k}`} value={v[k]} onChange={set(k)} {...extra} />
      {errors[k] && <div className="msg">{errors[k]}</div>}
    </div>
  );
  const opt = <span className="muted">(optional)</span>;
  return (
    <div className="overlay">
      <form className="modal modal-wide" onSubmit={save} onKeyDown={noEnterSave} noValidate>
        <div className="between"><h2>{isNew ? 'Create contractor' : `Edit ${c.name}`}</h2><button type="button" className="btn btn-sm btn-ghost" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="modal-cols">
        <div className="modal-col">
        <div className="op-form-sec">Contact</div>
        <div className="grid g2" style={{ gap: 10 }}>
          {field('name', <>Contractor name <span className="req">*</span></>, { autoFocus: true, maxLength: 150 })}
          {field('phone', <>Mobile number <span className="req">*</span></>, mobileInput((val) => { setV((cur) => ({ ...cur, phone: val })); setErrors((er) => ({ ...er, phone: null })); }))}
          {field('company', <>Company / agency {opt}</>, { maxLength: 150 })}
          {field('email', <>Email {opt}</>, { type: 'email', maxLength: 150 })}
        </div>
        <div className="fld" style={{ marginBottom: 10 }}>
          <label htmlFor="k-address"><span>Address {opt}</span></label>
          <textarea id="k-address" rows={2} value={v.address} onChange={set('address')} maxLength={400} placeholder="Door no., street, area, city, PIN" />
        </div>
        <PhotoField current={kPhotoUrl(c)} name={v.name || c?.name} value={photo} onChange={setPhoto} />
        {field('notes', <>Notes {opt}</>, { maxLength: 300 })}
        </div>
        <div className="modal-col">
        <div className="op-form-sec">Tax and bank {opt}</div>
        <div className="grid g2" style={{ gap: 10 }}>
          {field('gstin', 'GSTIN', { maxLength: 15, style: { textTransform: 'uppercase' } })}
          {field('pan', 'PAN', { maxLength: 10, style: { textTransform: 'uppercase' } })}
          {field('bankAccount', 'Bank account number', { inputMode: 'numeric', maxLength: 30 })}
          {field('ifsc', 'IFSC', { maxLength: 11, style: { textTransform: 'uppercase' } })}
        </div>
        <div className="op-form-sec">Pay terms {opt}</div>
        <div className="grid g2" style={{ gap: 10 }}>
          <div className="fld" style={{ marginBottom: 10 }}>
            <label htmlFor="k-paytype"><span>Payment basis</span></label>
            <select id="k-paytype" className="fld-select" value={v.payType} onChange={(e) => { const t = e.target.value; setV({ ...v, payType: t, payRate: v.payRate || (standardRates[t] > 0 ? String(standardRates[t]) : '') }); setErrors({ ...errors, payRate: null }); }}>
              <option value="">Not set</option>
              {payTypes.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
            </select>
            <div className="msg help">Used for operators referred by this contractor who have no pay basis of their own.</div>
          </div>
          {v.payType && field('payRate', v.payType === 'project' ? 'Amount for the whole project (₹)' : `Rate per ${payTypes.find((t) => t.key === v.payType)?.unit} (₹)`, { type: 'number', min: 0, step: '0.01' })}
        </div>
        {!isNew && (
          <label className="row small" style={{ gap: 6, cursor: 'pointer' }}>
            <input type="checkbox" checked={v.status === 'inactive'} onChange={(e) => setV({ ...v, status: e.target.checked ? 'inactive' : 'active' })} />
            Inactive (not offered when creating operators)
          </label>
        )}
        </div>
        </div>
        {serverError && <div className="login-error">{serverError}</div>}
        <div className="row" style={{ justifyContent: 'space-between', marginTop: 14 }}>
          <span className="tiny muted"><span className="req">*</span> mandatory</span>
          <span className="row" style={{ gap: 8 }}>
            <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : isNew ? 'Create contractor' : 'Save changes'}</button>
          </span>
        </div>
      </form>
    </div>
  );
}

const STRENGTH = [['', ''], ['Very weak', 'var(--red)'], ['Weak', 'var(--red)'], ['Fair', 'var(--amber)'], ['Good', 'var(--amber)'], ['Strong', 'var(--green)']];

/** Password box with show/hide, a strength bar and the rules ticked as they are met. */
function PasswordField({ label, value, onChange, error, hint }) {
  const [show, setShow] = useState(false);
  const score = passwordScore(value);
  const [word, color] = STRENGTH[score];
  return (
    <div className={`fld ${error ? 'red' : ''}`} style={{ marginBottom: 10 }}>
      <label htmlFor="op-password"><span>{label}</span></label>
      <div className="pw-wrap">
        <input id="op-password" type={show ? 'text' : 'password'} autoComplete="new-password" spellCheck={false} autoCapitalize="none"
          maxLength={200} value={value} onChange={onChange} />
        <button type="button" className="btn btn-sm btn-ghost pw-eye" onClick={() => setShow((x) => !x)} aria-label={show ? 'Hide password' : 'Show password'}>{show ? 'Hide' : 'Show'}</button>
      </div>
      {value && (
        <div className="pw-meter" aria-live="polite">
          <div className="pw-bar"><span style={{ width: `${(score / PASSWORD_RULES.length) * 100}%`, background: color }} /></div>
          <span className="tiny bold" style={{ color }}>{word}</span>
        </div>
      )}
      <ul className="pw-rules">
        {PASSWORD_RULES.map((r) => {
          const ok = r.test(value || '');
          return <li key={r.key} className={ok ? 'ok' : ''}>{ok ? '✓' : '○'} {r.text}</li>;
        })}
      </ul>
      {error ? <div className="msg">{error}</div> : hint ? <div className="msg help">{hint}</div> : null}
    </div>
  );
}
