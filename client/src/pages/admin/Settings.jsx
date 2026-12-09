import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, currentUser, useApi, fmtUS, clearSession } from '../../api.js';
import FormSettings from './FormSettings.jsx';
import EmailReports from './EmailReports.jsx';
import SecurityBackups from './SecurityBackups.jsx';
import { Topbar } from '../../components/AdminLayout.jsx';
import { Card, Loading, PasswordInput, Pill, Toggle, useToast } from '../../components/ui.jsx';
import { ACCESSION_LIMITS, formatAccession, validateAccessionSettings } from '../../../../shared/accession.js';

const TABS = [['general', 'General'], ['form', 'New record form'], ['email', 'Email reports'], ['security', 'Security & backups']];

export default function Settings() {
  const [params, setParams] = useSearchParams();
  const tab = TABS.some(([k]) => k === params.get('tab')) ? params.get('tab') : 'general';
  const tabs = (
    <div className="tabs-pill" style={{ marginLeft: 16 }}>
      {TABS.map(([k, label]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setParams(k === 'general' ? {} : { tab: k })}>{label}</button>)}
    </div>
  );
  if (tab === 'form') return <><Topbar title="Settings">{tabs}</Topbar><FormSettings /></>;
  if (tab === 'email') return <><Topbar title="Settings">{tabs}</Topbar><EmailReports /></>;
  if (tab === 'security') return <><Topbar title="Settings">{tabs}</Topbar><SecurityBackups /></>;
  return <GeneralSettings tabs={tabs} />;
}

function GeneralSettings({ tabs }) {
  const { data, error, setData, reload } = useApi('/admin/settings');
  const toast = useToast();
  const me = currentUser();
  const [lists, setLists] = useState(null); // which name list is open
  if (!data) return <><Topbar title="Settings">{tabs}</Topbar><Loading error={error} /></>;

  const tryIt = async (fn, ok) => { try { const r = await fn(); if (ok) toast.success(ok, { title: 'Saved' }); return r; } catch (e) { toast.error(e.message, { title: 'Not saved' }); return null; } };
  const toggle = async (c, on) => {
    setData({ ...data, checks: data.checks.map((x) => (x.key === c.key ? { ...x, on } : x)) });
    const r = await tryIt(() => api.put(`/admin/settings/checks/${c.key}`, { on }), `${c.label} turned ${on ? 'on' : 'off'}. Change logged against ${me?.name}.`);
    if (!r) reload();
  };
  // Saved only when the admin clicks Save on the Targets card
  const saveTargets = async (values) => {
    const changed = data.targets.filter((t) => values[t.key] !== undefined && values[t.key].trim() !== String(t.value));
    // Full day before half day when the full day gets longer (and the other way round), so the server's
    // "half day shorter than full day" check always compares with the right value
    const fullUp = Number(values.full_day_hours) > Number(data.targets.find((t) => t.key === 'full_day_hours')?.value);
    const rank = (k) => (k === 'full_day_hours' ? (fullUp ? 0 : 2) : k === 'half_day_hours' ? 1 : 0);
    changed.sort((a, b) => rank(a.key) - rank(b.key));
    let ok = 0;
    for (const t of changed) {
      const r = await tryIt(() => api.put(`/admin/settings/targets/${t.key}`, { value: values[t.key].trim() }), null);
      if (r) ok += 1;
    }
    if (ok) toast.success(ok === 1 ? `${changed[0].label} saved.` : `${ok} targets saved.`, { title: 'Saved' });
    reload();
  };
  const saveProject = async (patch) => { const r = await tryIt(() => api.put('/admin/settings/project', patch), 'Project details saved.'); if (r) setData(r); };
  const saveShift = async (shift) => { const r = await tryIt(() => api.put('/admin/settings/shift', shift), 'Shift saved.'); if (r) setData(r); else reload(); };

  return (
    <>
      <Topbar title="Settings">{tabs}</Topbar>
      <div className="page settings-page">
        <div className="grid g3" style={{ alignItems: 'start' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <ProjectCard p={data.project} onSave={saveProject} />
            <ShiftCard s={data.shift} onSave={saveShift} />
            <DbConnectionCard />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <AccessionCard />
            <TargetsCard targets={data.targets} onSave={saveTargets} />

          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <RfidReaderCard />
            <Card title="Checks">
              {data.checks.map((c) => (
                <div key={c.key} className="check-row">
                  <Toggle on={c.on} onChange={(on) => toggle(c, on)} />
                  <div style={{ flex: 1, minWidth: 0 }}><div className="small bold">{c.label}</div><div className="tiny muted" style={{ marginTop: 2 }}>{c.sub}</div></div>
                </div>
              ))}
            </Card>
            <Card title="Spelling">
              {[['corrections', 'Common misspellings', data.lists.corrections, 0]].map(([k, label, count, pending]) => (
                <div key={k} className="between small" style={{ marginBottom: 6 }}>
                  <span>{label}{pending > 0 && <span style={{ marginLeft: 6 }}><Pill tone="amber">{pending} to approve</Pill></span>}</span>
                  <span className="row" style={{ gap: 6 }}><b>{fmtUS(count)}</b><button className="btn btn-sm" onClick={() => setLists(k)}>Manage</button></span>
                </div>
              ))}
              <div className="tiny muted" style={{ lineHeight: 1.5 }}>Wrong spellings the spell check always corrects. Publisher and author names are taken as the operator types them.</div>
            </Card>

          </div>
        </div>
      </div>
      {lists && <ListsModal kind={lists} onClose={() => { setLists(null); reload(); }} />}
    </>
  );
}

/* Same rules as the server (adminApi.js saveProject / saveTarget), shown before saving */
const wholeIn = (x, lo, hi) => { const n = Number(x); return String(x).trim() !== '' && Number.isInteger(n) && n >= lo && n <= hi; };
function projectErrors(v) {
  const e = {};
  const name = String(v.name ?? '').trim();
  if (!name) e.name = 'Give the project a name.';
  else if (name.length > 150) e.name = 'At most 150 characters.';
  const d = String(v.startDate ?? '');
  const dt = new Date(`${d}T00:00:00Z`);
  if (d && !(/^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === d)) e.startDate = 'Not a real date.';
  if (!wholeIn(v.totalDays, 1, 3650)) e.totalDays = 'A whole number from 1 to 3650.';
  if (!wholeIn(v.totalBooks, 1, 10000000)) e.totalBooks = 'A whole number from 1 to 10000000.';
  return e;
}
function targetError(t, raw) {
  const v = String(raw ?? '').trim();
  if (!['number', 'percent', 'minutes'].includes(t.type || t.valueType || 'number')) return v.length > 100 ? 'At most 100 characters.' : null;
  if (!v) return 'Required.';
  const m = /^([\d,]{1,12}(?:\.\d{1,2})?)\s*(%|[a-z]{0,10})$/i.exec(v);
  const x = m ? Number(m[1].replace(/,/g, '')) : NaN;
  if (!Number.isFinite(x) || x < 0) return 'Type a number.';
  if ((t.type || t.valueType) === 'percent' && x > 100) return 'From 0 to 100.';
  if ((t.type || t.valueType) === 'minutes' && (x < 1 || x > 1440)) return 'From 1 to 1440 minutes.';
  if (['daily', 'hourly'].includes(t.key) && (!Number.isInteger(x) || x < 1)) return 'A whole number of books, 1 or more (no decimals).';
  if (['full_day_hours', 'half_day_hours'].includes(t.key) && (!(x > 0 && x <= 24) || Math.round(x * 4) !== x * 4)) return 'From 0.25 to 24 hours, in quarter hours.';
  return null;
}
/** Half day must be shorter than full day (both on the Targets card). */
function dayHoursError(v) {
  const full = Number(v.full_day_hours); const half = Number(v.half_day_hours);
  return full > 0 && half > 0 && half >= full ? `A half day (${half} h) must be shorter than a full day (${full} h).` : null;
}

function TargetsCard({ targets, onSave }) {
  const initial = () => Object.fromEntries(targets.map((t) => [t.key, String(t.value ?? '')]));
  const [v, setV] = useState(initial);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setV(initial()); }, [targets]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = targets.some((t) => (v[t.key] ?? '').trim() !== String(t.value ?? ''));
  const errs = Object.fromEntries(targets.map((t) => [t.key, targetError(t, v[t.key])]).filter(([, e]) => e));
  if (!errs.half_day_hours && !errs.full_day_hours && dayHoursError(v) && targets.some((t) => t.key === 'half_day_hours')) errs.half_day_hours = dayHoursError(v);
  const hasErr = Object.keys(errs).length > 0;
  const save = async () => { if (hasErr) return; setBusy(true); try { await onSave(v); } finally { setBusy(false); } };
  return (
    <Card title="Targets" right={dirty && <span className="row" style={{ gap: 4 }}>
      <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setV(initial())}>Undo</button>
      <button className="btn btn-sm btn-primary" disabled={busy || hasErr} title={hasErr ? 'Fix the values marked in red first' : undefined} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
    </span>}>
      {targets.map((t) => (
        <div key={t.key} className="set-row">
          <div><div className="small">{t.label}</div>{t.sub && <div className="tiny muted">{t.sub}</div>}</div>
          <div style={{ textAlign: 'right' }}>
            <input className={`set-input${errs[t.key] ? ' bad' : ''}`} maxLength={t.key === 'break' ? 9 : 20} aria-invalid={!!errs[t.key]} value={v[t.key] ?? ''} onChange={(e) => setV({ ...v, [t.key]: e.target.value })} />
            {errs[t.key] && <div className="fb-err">{errs[t.key]}</div>}
          </div>
        </div>
      ))}
    </Card>
  );
}

function ProjectCard({ p, onSave }) {
  const [v, setV] = useState(p);
  const dirty = JSON.stringify(v) !== JSON.stringify(p);
  const errs = projectErrors(v);
  const hasErr = Object.keys(errs).length > 0;
  const f = (k, label, type = 'text', sub, extra = {}) => (
    <div className="set-row">
      <div><div className="small">{label}</div>{sub && <div className="tiny muted">{sub}</div>}</div>
      <div style={{ textAlign: 'right' }}>
        <input className={`set-input${errs[k] ? ' bad' : ''}`} aria-invalid={!!errs[k]} style={{ minWidth: type === 'text' ? 150 : 110, textAlign: type === 'text' ? 'left' : 'right' }} type={type} value={v[k] ?? ''} onChange={(e) => setV({ ...v, [k]: e.target.value })} {...extra} />
        {errs[k] && <div className="fb-err">{errs[k]}</div>}
      </div>
    </div>
  );
  return (
    <Card title="Project" right={dirty && <button className="btn btn-sm btn-primary" disabled={hasErr} title={hasErr ? 'Fix the values marked in red first' : undefined} onClick={() => !hasErr && onSave(v)}>Save</button>}>
      {f('name', 'Project name', 'text', undefined, { maxLength: 150 })}
      {f('startDate', 'Start date', 'date')}
      {f('totalDays', 'Project length', 'number', 'days', { min: 1, max: 3650, step: 1 })}
      {f('totalBooks', 'Books in the project', 'number', undefined, { min: 1, max: 10000000, step: 1 })}
    </Card>
  );
}

/**
 * Database connection: the MySQL database this app uses (server/dbSettings.js). Saving checks the connection first;
 * nothing changes if it fails. After a move to another database everyone logs in again (logins are kept in the database).
 */
function DbConnectionCard() {
  const { data, error, reload } = useApi('/admin/db-settings');
  const toast = useToast();
  const [v, setV] = useState(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null); // { ok, text }
  const [needAdmin, setNeedAdmin] = useState(false); // the typed database is new: ask for its first "admin" password
  const [adminPassword, setAdminPassword] = useState('');
  useEffect(() => {
    if (data) setV({ host: data.host, port: String(data.port), database: data.database, user: data.user, password: '' });
  }, [data]);
  if (!data || !v) return <Card title="Database connection"><div className="tiny muted">{error || 'Loading…'}</div></Card>;

  const errs = {};
  if (!v.host.trim()) errs.host = 'Enter the database server.';
  if (!/^\d{1,5}$/.test(v.port.trim()) || Number(v.port) < 1 || Number(v.port) > 65535) errs.port = 'From 1 to 65535.';
  if (!/^[A-Za-z0-9_]{1,64}$/.test(v.database.trim())) errs.database = 'Letters, digits and _ only.';
  if (!v.user.trim()) errs.user = 'Enter the MySQL user.';
  const hasErr = Object.keys(errs).length > 0;
  const moved = v.host.trim() !== data.host || v.port.trim() !== String(data.port) || v.database.trim() !== data.database;
  const dirty = moved || v.user.trim() !== data.user || v.password !== '';

  const run = (what) => async () => {
    if (busy || hasErr) return;
    setBusy(what); setMsg(null);
    try {
      const r = await api.post(`/admin/db-settings/${what}`, { ...v, host: v.host.trim(), port: v.port.trim(), database: v.database.trim(), user: v.user.trim(), adminPassword: needAdmin ? adminPassword : undefined });
      setMsg({ ok: true, text: r.message });
      if (what === 'test') setNeedAdmin(!!r.isNew);
      if (what === 'save') {
        toast.success(r.message, { title: 'Saved' });
        if (moved) {
          // Logins are kept in the database: on another database this login does not exist
          setTimeout(() => { clearSession(); window.location.href = '/login'; }, 1500);
        } else reload();
      }
    } catch (e) {
      setMsg({ ok: false, text: `${what === 'test' ? 'Test failed.' : 'Not saved.'} ${e.message}` });
      if (e.data?.needsAdminPassword) setNeedAdmin(true);
    } finally { setBusy(''); }
  };

  const f = (k, label, extra = {}) => (
    <div className="set-row">
      <div className="small">{label}{extra.required !== false && <span style={{ color: 'var(--red)' }}> *</span>}</div>
      <div style={{ textAlign: 'right' }}>
        <input className={`set-input${errs[k] ? ' bad' : ''}`} aria-invalid={!!errs[k]} aria-label={label} style={{ minWidth: 170 }}
          value={v[k]} onChange={(e) => { setV({ ...v, [k]: e.target.value }); setMsg(null); setNeedAdmin(false); }} autoCapitalize="none" spellCheck={false} autoComplete="off" {...extra} required={undefined} />
        {errs[k] && <div className="fb-err">{errs[k]}</div>}
      </div>
    </div>
  );
  return (
    <Card title="Database connection" right={<Pill tone={data.connected ? 'green' : 'red'}>{data.connected ? 'Connected' : 'Not connected'}</Pill>}>
      {data.connected && <div className="small" style={{ marginBottom: 4 }}>Using <b>{data.database}</b> on <b>{data.host}</b></div>}
      <div className="tiny muted" style={{ lineHeight: 1.5, marginBottom: 8 }}>
        The MySQL database this app uses. Saving checks the connection first; nothing changes if it fails. Everyone signs in again after it is changed.
      </div>
      {f('host', 'Database server', { placeholder: 'localhost' })}
      {f('port', 'Port', { inputMode: 'numeric', placeholder: '3306' })}
      {f('database', 'Database name')}
      {f('user', 'MySQL user')}
      <div className="set-row">
        <div className="small">MySQL password</div>
        <div style={{ textAlign: 'right' }}>
          <PasswordInput className="set-input" aria-label="MySQL password" style={{ minWidth: 170 }} value={v.password} autoComplete="new-password"
            placeholder={data.hasPassword ? 'Saved — leave empty to keep it' : 'No password saved'} onChange={(e) => { setV({ ...v, password: e.target.value }); setMsg(null); }} />
        </div>
      </div>
      {needAdmin && (
        <div className="set-row">
          <div><div className="small">Admin password<span style={{ color: 'var(--red)' }}> *</span></div><div className="tiny muted">first "admin" login of the new database</div></div>
          <div style={{ textAlign: 'right' }}>
            <PasswordInput className="set-input" aria-label="Admin password for the new database" style={{ minWidth: 170 }} value={adminPassword} autoComplete="new-password"
              placeholder="8+ chars, A-z, 0-9, @#" onChange={(e) => { setAdminPassword(e.target.value); setMsg(null); }} />
          </div>
        </div>
      )}
      {msg && <div className="small" role={msg.ok ? 'status' : 'alert'} style={{ marginTop: 8, color: msg.ok ? 'var(--green, #1e7b45)' : 'var(--red, #c0392b)' }}>{msg.text}</div>}
      <div className="row" style={{ justifyContent: 'flex-end', gap: 6, marginTop: 10 }}>
        {dirty && <button className="btn btn-sm btn-ghost" disabled={!!busy} onClick={() => { setV({ host: data.host, port: String(data.port), database: data.database, user: data.user, password: '' }); setMsg(null); }}>Undo</button>}
        <button className="btn btn-sm" disabled={!!busy || hasErr} onClick={run('test')}>{busy === 'test' ? 'Testing…' : 'Test connection'}</button>
        <button className="btn btn-sm btn-primary" disabled={!!busy || hasErr || !dirty} title={!dirty ? 'Nothing changed' : undefined} onClick={run('save')}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
      </div>
    </Card>
  );
}

/** Accession number: automatic or typed, starting number, prefix, suffix and digits, saved together. */
function AccessionCard() {
  const toast = useToast();
  const { data, error, setData } = useApi('/admin/accession');
  const [v, setV] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (data && !v) setV({ ...data.settings, next: String(data.next) }); }, [data, v]);
  // Each prefix/suffix is its own series: the highest number used is looked up for the one being typed
  const seriesKey = v ? JSON.stringify([v.prefix, v.suffix]) : '';
  const [series, setSeries] = useState({ key: '', highest: null });
  useEffect(() => {
    if (!v) return undefined;
    const t = setTimeout(() => {
      api.get(`/admin/accession?prefix=${encodeURIComponent(v.prefix || '')}&suffix=${encodeURIComponent(v.suffix || '')}`)
        .then((r) => setSeries({ key: seriesKey, highest: r.highestUsed })).catch(() => {});
    }, 300);
    return () => clearTimeout(t);
  }, [seriesKey]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data || !v) return <Card title="Accession number"><div className="tiny muted">{error || 'Loading…'}</div></Card>;

  const saved = { ...data.settings, next: String(data.next) };
  const dirty = JSON.stringify(v) !== JSON.stringify(saved);
  const fmt = { ...v, digits: Number(v.digits) || 1 };
  const n = Number(v.next);
  const isSaved = v.prefix === data.settings.prefix && v.suffix === data.settings.suffix;
  const highest = series.key === seriesKey ? series.highest : isSaved ? data.highestUsed : null;
  const nextOk = Number.isInteger(n) && n >= 1 && !(highest && n <= highest);
  const problems = validateAccessionSettings({ ...v, digits: Number(v.digits) });
  const err = (k) => problems.find((p) => p.prop === `accession.${k}`)?.message;
  const set = (k, clean = (x) => x) => (e) => setV({ ...v, [k]: clean(e.target.value) });
  const noSpace = (x) => x.replace(/\s/g, '');

  const save = async () => {
    if (problems.length) { toast.warning(problems[0].message); return; }
    if (!nextOk) { toast.warning(highest ? `The starting number must be above ${highest}: ${formatAccession(highest, fmt)} is already used.` : 'The starting number must be a whole number above 0.'); return; }
    if (n !== data.next && !window.confirm(`Every computer will continue from ${formatAccession(n, fmt)}. Continue?`)) return;
    setBusy(true);
    try {
      const r = await api.put('/admin/accession', { ...v, digits: Number(v.digits), next: n });
      setData(r);
      setV({ ...r.settings, next: String(r.next) });
      toast.success(`Next accession number: ${r.nextFormatted}.`, { title: 'Accession saved' });
    } catch (e) { toast.error(e.message, { title: 'Not saved' }); }
    setBusy(false);
  };

  const row = (label, sub, input, e) => (
    <div style={{ padding: '6px 0' }}>
      <div className="set-row" style={{ padding: 0 }}>
        <div><div className="small">{label}</div>{sub && <div className="tiny muted">{sub}</div>}</div>
        {input}
      </div>
      {e && <div className="fb-err">{e}</div>}
    </div>
  );
  return (
    <Card title="Accession number" right={dirty && <span className="row" style={{ gap: 4 }}>
      <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setV(saved)}>Undo</button>
      <button className="btn btn-sm btn-primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
    </span>}>
      <div className="tiny muted" style={{ marginBottom: 4, lineHeight: 1.45 }}>
        Given automatically on save.
      </div>
      {row('Start from (next number)', highest ? `Highest used: ${formatAccession(highest, fmt)}` : `No numbers used yet${v.prefix || v.suffix ? ' with this prefix/suffix' : ''}`,
        <input className="set-input" type="number" min={1} step={1} style={{ width: 120 }} value={v.next} onChange={set('next')} />,
        v.next !== '' && !nextOk ? (highest ? `Must be above ${highest}.` : 'A whole number above 0.') : null)}
      {row('Prefix', 'Before the number, e.g. LIB/',
        <input className="set-input mono" style={{ width: 120, textAlign: 'left' }} maxLength={ACCESSION_LIMITS.prefix} placeholder="none" value={v.prefix} onChange={set('prefix', noSpace)} />, err('prefix'))}
      {row('Suffix', 'After the number, e.g. /2026',
        <input className="set-input mono" style={{ width: 120, textAlign: 'left' }} maxLength={ACCESSION_LIMITS.suffix} placeholder="none" value={v.suffix} onChange={set('suffix', noSpace)} />, err('suffix'))}
      {row('Digits', 'Padded with zeros to this length',
        <input className="set-input" type="number" min={ACCESSION_LIMITS.minDigits} max={ACCESSION_LIMITS.maxDigits} style={{ width: 70 }} value={v.digits} onChange={set('digits')} />, err('digits'))}
      <div className="fb-note" style={{ marginTop: 6, marginBottom: 0 }}>
        Next numbers: <b className="mono">{formatAccession(nextOk ? n : data.next, fmt)}</b>, <span className="mono">{formatAccession((nextOk ? n : data.next) + 1, fmt)}</span>, <span className="mono">{formatAccession((nextOk ? n : data.next) + 2, fmt)}</span> …
        {data.withoutAccession > 0 && <div className="tiny muted" style={{ marginTop: 2 }}>{data.withoutAccession} saved record(s) have no accession number yet.</div>}
      </div>
    </Card>
  );
}

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
function ShiftCard({ s, onSave }) {
  const [v, setV] = useState(s || { start: '09:00', end: '17:30', lateAfter: '09:30', workDays: DAYS.slice(0, 6) });
  const dirty = JSON.stringify(v) !== JSON.stringify(s);
  const t = (k, label) => (
    <div className="set-row">
      <div className="small">{label}</div>
      <input className="set-input" type="time" value={v[k] || ''} onChange={(e) => setV({ ...v, [k]: e.target.value })} />
    </div>
  );
  return (
    <Card title="Shift" right={dirty && <button className="btn btn-sm btn-primary" onClick={() => onSave(v)}>Save</button>}>
      {t('start', 'Starts')}
      {t('end', 'Ends')}
      {t('lateAfter', 'Late after')}
      <div className="small" style={{ margin: '8px 0 6px' }}>Working days</div>
      <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
        {DAYS.map((d) => (
          <button key={d} className={`btn btn-sm ${v.workDays.includes(d) ? 'btn-primary' : ''}`} onClick={() => setV({ ...v, workDays: v.workDays.includes(d) ? v.workDays.filter((x) => x !== d) : [...v.workDays, d] })}>{d}</button>
        ))}
      </div>
    </Card>
  );
}

const LIST_TITLE = { publishers: 'Approved publishers', authors: 'Approved authors', corrections: 'Common misspellings' };
function ListsModal({ kind, onClose }) {
  const toast = useToast();
  const [q, setQ] = useState('');
  const [data, setData] = useState(null);
  const [name, setName] = useState('');
  const [correct, setCorrect] = useState('');
  const load = (search = q) => api.get(`/admin/lists/${kind}?q=${encodeURIComponent(search)}`).then(setData).catch((e) => toast.error(e.message, { title: 'List not loaded' }));
  useEffect(() => { load(''); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [kind]);
  const add = async (e) => {
    e.preventDefault();
    if (kind === 'corrections' && name.trim().toLowerCase() === correct.trim().toLowerCase()) { toast.error('The wrong spelling and the right one are the same. Type the misspelt word first, then the correct word.', { title: 'Not added' }); return; }
    const send = async (replace) => {
      setData(await api.post(`/admin/lists/${kind}`, { name, correct, ...(replace ? { replace: true } : {}) }));
      setName(''); setCorrect(''); setQ('');
      toast.success(replace ? `${name.trim()} now corrects to ${correct.trim()}.` : `${name.trim()} is on the list now.`, { title: replace ? 'Replaced' : 'Added' });
    };
    try { await send(false); } catch (x) {
      // Already on the list with another right spelling: ask before replacing it
      if (x.status === 409 && window.confirm(`${x.message}

OK: replace it.
Cancel: keep the one on the list.`)) {
        try { await send(true); } catch (y) { toast.error(y.message, { title: 'Not replaced' }); }
      } else if (x.status !== 409) toast.error(x.message, { title: 'Not added' });
    }
  };
  const change = async (item, action) => {
    if (action === 'delete' && !window.confirm(`Remove "${item.name}" from the list?`)) return;
    try { setData(await api.post(`/admin/lists/${kind}/${encodeURIComponent(item.id)}/${action}`)); toast.success(`${item.name} ${action === 'approve' ? 'approved for everyone' : 'removed from the list'}.`); } catch (x) { toast.error(x.message); }
  };
  return (
    <div className="overlay">
      <div className="modal" style={{ width: 560 }}>
        <div className="between"><h2>{LIST_TITLE[kind]}</h2><button className="btn btn-sm btn-ghost" onClick={onClose}>✕</button></div>
        <form className="row" style={{ gap: 6, marginTop: 12 }} onSubmit={add}>
          <input className="fb-input" maxLength={kind === 'corrections' ? 80 : 255} placeholder={kind === 'authors' ? 'Surname, First names' : kind === 'corrections' ? 'Wrong spelling' : 'Publisher name'} value={name} onChange={(e) => setName(e.target.value)} />
          {kind === 'corrections' && <input className="fb-input" maxLength={80} placeholder="Right spelling" value={correct} onChange={(e) => setCorrect(e.target.value)} />}
          <button className="btn btn-primary" disabled={!name.trim()}>Add</button>
        </form>
        <input className="fb-input" maxLength={60} style={{ marginTop: 8 }} placeholder="Search" value={q} onChange={(e) => { setQ(e.target.value); load(e.target.value); }} />
        <div style={{ maxHeight: 360, overflowY: 'auto', overflowX: 'auto', marginTop: 8 }}>
          <table className="table">
            <tbody>
              {!data && <tr><td className="muted">Loading…</td></tr>}
              {data?.items.length === 0 && <tr><td className="muted">Nothing found.</td></tr>}
              {data?.items.map((i) => (
                <tr key={i.id}>
                  <td className="bold">{i.name}{i.correct && <span className="muted"> → {i.correct}</span>}</td>
                  <td>{i.status === 'pending' && <Pill tone="amber">Typed by {i.addedBy || 'an operator'}, {i.added}</Pill>}</td>
                  <td className="r" style={{ whiteSpace: 'nowrap' }}>
                    {i.status === 'pending' && <button className="btn btn-sm" onClick={() => change(i, 'approve')}>Approve</button>}
                    <button className="btn btn-sm btn-ghost" onClick={() => change(i, 'delete')}>Remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/** RFID reader: which operator logins have a reader on their PC and write accession numbers to book tags after saving. */
function RfidReaderCard() {
  const toast = useToast();
  const me = currentUser();
  const { data, setData, error } = useApi('/admin/tag-writers');
  const [busyId, setBusyId] = useState(null);
  const [query, setQuery] = useState('');
  const [view, setView] = useState('all');
  // Someone just turned on or off stays in the list shown (e.g. under "Off") until the list is changed, so the row
  // does not jump away under the mouse
  const [stay, setStay] = useState(() => new Set());
  useEffect(() => { setStay(new Set()); }, [view, query]);
  const ops = data?.operators || [];
  const set = async (op, want) => {
    setBusyId(op.id);
    setStay((x) => new Set(x).add(op.id));
    setData({ operators: ops.map((o) => (o.id === op.id ? { ...o, on: want } : o)) });
    try {
      setData(await api.put(`/admin/tag-writers/${op.id}`, { on: want }));
      toast.success(want ? `${op.name} places the book's tag on the reader after each save.` : `${op.name} saves records as usual, with no tag screen.`, { title: `RFID reader turned ${want ? 'on' : 'off'} for ${op.name}. Change logged against ${me?.name}.` });
    } catch (e) {
      setData({ operators: ops });
      toast.error(e.message, { title: 'Not saved' });
    } finally { setBusyId(null); }
  };
  const count = ops.filter((o) => o.on).length;
  const q = query.trim().toLowerCase();
  const shown = ops.filter((o) =>
    (view === 'all' || stay.has(o.id) || (view === 'on' ? o.on : !o.on)) &&
    (!q || `${o.name} ${o.id} ${o.pc || ''}`.toLowerCase().includes(q)));
  return (
    <Card title="RFID reader" right={data ? <span className="tiny muted">{count} of {ops.length} operators</span> : null}>
      <div className="small bold">Write accession number to the tag</div>
      <div className="tiny muted" style={{ marginTop: 2, lineHeight: 1.5 }}>
        Only for PCs with the reader connected.
      </div>
      {error && <div className="tiny" style={{ marginTop: 8, color: 'var(--red, #c0392b)' }}>{error}</div>}
      {!data && !error && <div className="tiny muted" style={{ marginTop: 8 }}>Loading…</div>}
      {data && ops.length === 0 && <div className="tiny muted" style={{ marginTop: 8 }}>No operators yet.</div>}
      {ops.length > 0 && (
        <>
          <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap', alignItems: 'center' }}>
            <input className="fb-input" style={{ flex: '1 1 180px', minWidth: 0 }} placeholder="Search name, ID or PC" value={query} onChange={(e) => setQuery(e.target.value)} />
            <div className="tabs-pill">
              {[['all', `All ${ops.length}`], ['on', `On ${count}`], ['off', `Off ${ops.length - count}`]].map(([k, label]) => (
                <button key={k} className={view === k ? 'on' : ''} onClick={() => setView(k)}>{label}</button>
              ))}
            </div>
          </div>
          <div style={{ marginTop: 8, maxHeight: 320, overflowY: 'auto', border: '1px solid var(--line, #e5e7eb)', borderRadius: 8 }}>
            {shown.length === 0 && <div className="tiny muted" style={{ padding: 12 }}>No operators match.</div>}
            {shown.map((o) => (
              <div key={o.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderBottom: '1px solid var(--line, #eee)' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="small bold">{o.name}</div>
                  <div className="tiny muted">{o.id}{o.pc ? ` · ${o.pc}` : ''}{o.pending ? ' · pending' : ''}{o.disabled ? ' · login disabled' : ''}</div>
                </div>
                <span className="tiny muted">{o.on ? 'On' : 'Off'}</span>
                <Toggle on={o.on} onChange={(v) => set(o, v)} disabled={busyId === o.id || o.disabled} title={o.disabled ? 'The login is disabled' : o.on ? 'Turn off' : 'Turn on'} />
              </div>
            ))}
          </div>
          <div className="tiny muted" style={{ marginTop: 6 }}>Showing {shown.length} of {ops.length}</div>
        </>
      )}
    </Card>
  );
}
