import { useEffect, useRef, useState } from 'react';
import { Fragment, useEffect as useEffectSL } from 'react';
import { api, download, pickSaveFile, saveToFile, useApi } from '../../api.js';
import { Card, DownloadLink, Loading, Pill, Toggle, useToast } from '../../components/ui.jsx';
import { IconDownload } from '../../components/Icons.jsx';
import { Pager } from '../operator/MyRecords.jsx';
import { idleLabel } from '../../components/IdleLogout.jsx';

/* Settings > Security & backups: auto logout when idle, and database backups (now and on a schedule) */
export default function SecurityBackups() {
  return (
    <div className="page settings-page">
      <div className="grid sb-grid">
        <AutoLogoutCard />
        <BackupsCard />
      </div>
      <AuditLogCard />
      <SystemLogCard />
    </div>
  );
}

/* ---------------- Auto logout ---------------- */
const PRESETS = [0.25, 0.5, 1, 2, 4, 8];
const hoursError = (raw) => {
  const s = String(raw ?? '').trim();
  if (s === '') return 'Enter the number of hours, or 0 for never.';
  const h = Number(s);
  if (!Number.isFinite(h) || h < 0 || h > 24) return 'From 0 (never) to 24 hours.';
  if (Math.round(h * 4) !== h * 4) return 'Use steps of 15 minutes: 0.25, 0.5, 0.75, 1 …';
  return null;
};

function AutoLogoutCard() {
  const { data, error, setData } = useApi('/admin/security');
  const toast = useToast();
  const [v, setV] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (data) setV(String(data.idleLogoutHours)); }, [data]);
  if (!data) return <Card title="Auto logout"><Loading error={error} /></Card>;

  const err = hoursError(v);
  const dirty = !err && Number(v) !== Number(data.idleLogoutHours);
  const save = async () => {
    if (err || busy) return;
    setBusy(true);
    try {
      const r = await api.put('/admin/security', { idleLogoutHours: Number(v) });
      setData(r);
      toast.success(Number(v) ? `Everyone is logged out after ${idleLabel(Math.round(Number(v) * 60))} without using the screen. Open screens follow within 5 minutes.` : 'Auto logout is off.', { title: 'Saved' });
    } catch (e) { toast.error(e.message, { title: 'Not saved' }); } finally { setBusy(false); }
  };
  const minutes = Math.round(Number(v) * 60);
  return (
    <Card title="Auto logout" right={<Pill tone={Number(data.idleLogoutHours) ? 'green' : 'gray'}>{Number(data.idleLogoutHours) ? `On · ${idleLabel(Math.round(data.idleLogoutHours * 60))}` : 'Off'}</Pill>}>
      <p className="small muted" style={{ lineHeight: 1.55, marginBottom: 12 }}>
        When nobody uses the keyboard or mouse for this long, the login ends and the login page opens. This protects records
        when a computer is left unattended. Operators and admins both. One minute before, a notice offers to stay logged in.
      </p>
      <div className="fb-row">
        <label htmlFor="idle-hours" className="small bold">Log out after no activity for</label>
        <div className="row" style={{ gap: 8, marginTop: 6, alignItems: 'center' }}>
          <input id="idle-hours" className={`set-input${err ? ' bad' : ''}`} type="number" min={0} max={24} step={0.25} style={{ width: 90 }}
            value={v} aria-invalid={!!err} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') save(); }} />
          <span className="small">hours</span>
          {!err && <span className="tiny muted">{minutes ? `= ${idleLabel(minutes)}` : 'never'}</span>}
        </div>
        {err && <div className="fb-err">{err}</div>}
      </div>
      <div className="sb-presets">
        {PRESETS.map((h) => <button key={h} type="button" className={`sched-chip ${Number(v) === h ? 'on' : ''}`} onClick={() => setV(String(h))}>{idleLabel(h * 60)}</button>)}
        <button type="button" className={`sched-chip ${v !== '' && Number(v) === 0 ? 'on' : ''}`} onClick={() => setV('0')}>Never</button>
      </div>
      <div className="tiny muted" style={{ marginTop: 10, lineHeight: 1.5 }}>
        An auto logout records an operator's logout at the last time the screen was used (shown on Attendance). Logging in again the same day carries on the same day.
      </div>
      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 12, gap: 6 }}>
        {dirty && <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setV(String(data.idleLogoutHours))}>Undo</button>}
        <button className="btn btn-sm btn-primary" disabled={!dirty || busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </Card>
  );
}

/* ---------------- Backups ---------------- */
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
// Backups are MySQL dump files (.sql); older ones are compressed (.sql.gz)
const SQL_FILE = { description: 'MySQL backup', ext: '.sql', mime: 'application/sql' };
const fileType = (name) => (name.endsWith('.gz') ? undefined : SQL_FILE);
const size = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(2)} GB` : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const when = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '');
const dayLabel = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

function BackupsCard() {
  const { data, error, setData, reload } = useApi('/admin/backups');
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [s, setS] = useState(null);
  const [wasRunning, setWasRunning] = useState(false);
  const saveTo = useRef(undefined); // where "Back up now" saves the file: a picked file, false = browser download, undefined = none
  useEffect(() => { if (data && !s) setS(data.settings); }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  // While a backup is being written, follow it every 2 seconds and say when it is done
  const running = !!data?.running;
  useEffect(() => {
    if (!running) return undefined;
    setWasRunning(true);
    const t = setInterval(reload, 2000);
    return () => clearInterval(t);
  }, [running, reload]);
  useEffect(() => {
    if (!wasRunning || running || !data?.last) return;
    setWasRunning(false);
    const target = saveTo.current;
    saveTo.current = undefined;
    if (!data.last.ok) { toast.error(data.last.error, { title: 'Backup failed' }); return; }
    if (target === undefined) { toast.success(`${data.last.file} (${size(data.last.size)}) is ready to download.`, { title: 'Backup made' }); return; }
    const url = `/api/admin/backups/${encodeURIComponent(data.last.file)}/download`;
    if (target) {
      saveToFile(target, url)
        .then(() => toast.success(`Saved as ${target.name} (${size(data.last.size)}) in the folder you chose.`, { title: 'Backup saved' }))
        .catch((e) => toast.error(`${e.message} The backup is still on the server: use Download below.`, { title: 'Backup not saved' }));
    } else {
      download(url)
        .then(() => toast.success(`${data.last.file} (${size(data.last.size)}) is downloading to your Downloads folder.`, { title: 'Backup made' }))
        .catch((e) => toast.error(e.message, { title: 'Not downloaded' }));
    }
  }, [running, wasRunning, data, toast]);

  if (!data || !s) return <Card title="Backups"><Loading error={error} /></Card>;

  // Asks first where to save the backup (folder and file name), then makes it and saves it there
  const backupNow = async () => {
    let target;
    try { target = await pickSaveFile(`backup-${new Date().toISOString().slice(0, 10)}.sql`, SQL_FILE); } catch (e) { toast.error(e.message, { title: 'Cannot save there' }); return; }
    if (target === null) return; // cancelled: no backup
    saveTo.current = target || false;
    setBusy(true);
    // A small database can be done before the answer comes: wasRunning makes the save run in that case too
    try { setData(await api.post('/admin/backups')); setWasRunning(true); } catch (e) { saveTo.current = undefined; toast.error(e.message, { title: 'Backup not made' }); } finally { setBusy(false); }
  };
  // Download a saved backup: asks where to save it
  const downloadFile = async (f) => {
    const url = `/api/admin/backups/${encodeURIComponent(f.name)}/download`;
    try {
      const target = await pickSaveFile(f.name, fileType(f.name));
      if (target === null) return;
      if (!target) { await download(url); return; }
      await saveToFile(target, url);
      toast.success(`Saved as ${target.name} in the folder you chose.`, { title: 'Backup saved' });
    } catch (e) { toast.error(e.message, { title: 'Not downloaded' }); }
  };
  const remove = async (f) => {
    if (!window.confirm(`Delete the backup ${f.name}? It cannot be brought back.`)) return;
    try { setData(await api.post(`/admin/backups/${encodeURIComponent(f.name)}/delete`)); toast.success('Backup deleted.', { title: 'Deleted' }); } catch (e) { toast.error(e.message, { title: 'Not deleted' }); }
  };
  const keepErr = !Number.isInteger(Number(s.keep)) || Number(s.keep) < 1 || Number(s.keep) > 365 ? 'A whole number from 1 to 365.' : null;
  const timeErr = /^([01]\d|2[0-3]):[0-5]\d$/.test(s.time || '') ? null : 'Choose a time.';
  const dirty = JSON.stringify({ ...s, keep: Number(s.keep) }) !== JSON.stringify(data.settings);
  const saveSettings = async () => {
    if (keepErr || timeErr) return;
    setBusy(true);
    try {
      const r = await api.put('/admin/backups/settings', { ...s, keep: Number(s.keep) });
      setData(r); setS(r.settings);
      toast.success(r.settings.auto ? `Automatic backup ${r.settings.frequency === 'daily' ? 'every day' : `every ${r.settings.weekday}`} at ${r.settings.time}.` : 'Automatic backups are off.', { title: 'Saved' });
    } catch (e) { toast.error(e.message, { title: 'Not saved' }); } finally { setBusy(false); }
  };
  const last = data.files[0];

  return (
    <Card title="Backups" right={<Pill tone={data.settings.auto ? 'green' : 'amber'}>{data.settings.auto ? 'Automatic: on' : 'Automatic: off'}</Pill>}>
      <p className="small muted" style={{ lineHeight: 1.55, marginBottom: 12 }}>
        A full copy of the database. Keep a recent copy off this server too.
      </p>

      {/* Back up now */}
      <div className="backup-now">
        <div className="grow">
          <div className="small bold">{running ? 'Making a backup…' : last ? `Last backup: ${when(last.created)}` : 'No backup yet'}</div>
          <div className="tiny muted" style={{ marginTop: 2 }}>
            {running ? `Started ${when(data.running.startedAt)} by ${data.running.by}. You can leave this page; it carries on.`
              : data.next ? `Next automatic backup: ${when(data.next)}` : 'Automatic backups are off. Make one now, or turn them on below.'}
          </div>
          {data.last && !data.last.ok && !running && <div className="fb-err">Last try failed ({when(data.last.at)}): {data.last.error}</div>}
        </div>
        <button className="btn btn-primary" disabled={busy || running} onClick={backupNow}>{running ? <><span className="spinner" aria-hidden="true" /> Backing up…</> : 'Back up now'}</button>
      </div>

      {/* Folder on the server */}
      <div className="fb-group" style={{ marginTop: 14 }}>Backup folder</div>
      <div className="fb-row" style={{ marginBottom: 10 }}>
        <input id="backup-folder" className="set-input mono" style={{ width: '100%', textAlign: 'left' }}
          placeholder={data.defaultFolder} value={s.folder || ''} onChange={(e) => setS({ ...s, folder: e.target.value })}
          aria-label="Backup folder on the server" />
        <div className="tiny muted" style={{ marginTop: 4 }}>Full path on the server, e.g. D:\Backups. Empty = default folder.</div>
      </div>

      {/* Automatic */}
      <div className="fb-group" style={{ marginTop: 14 }}>Automatic backup</div>
      <div className="check-row" style={{ marginBottom: 10 }}>
        <Toggle on={!!s.auto} onChange={(on) => setS({ ...s, auto: on })} />
        <div><div className="small bold">Make a backup automatically</div><div className="tiny muted" style={{ marginTop: 2 }}>Runs on the server, even when nobody is logged in.</div></div>
      </div>
      {s.auto && (
        <div className="sb-auto">
          <div className="seg">
            <button type="button" className={s.frequency === 'daily' ? 'on' : ''} onClick={() => setS({ ...s, frequency: 'daily' })}>Every day</button>
            <button type="button" className={s.frequency === 'weekly' ? 'on' : ''} onClick={() => setS({ ...s, frequency: 'weekly' })}>Every week</button>
          </div>
          {s.frequency === 'weekly' && (
            <label className="small row" style={{ gap: 6 }}>on
              <select className="set-input" style={{ textAlign: 'left', width: 90 }} value={s.weekday} onChange={(e) => setS({ ...s, weekday: e.target.value })}>
                {WEEKDAYS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </label>
          )}
          <label className="small row" style={{ gap: 6 }}>at
            <input type="time" className={`set-input${timeErr ? ' bad' : ''}`} style={{ width: 110 }} value={s.time} onChange={(e) => setS({ ...s, time: e.target.value })} />
          </label>
          <label className="small row" style={{ gap: 6 }}>keep the last
            <input type="number" min={1} max={365} step={1} className={`set-input${keepErr ? ' bad' : ''}`} style={{ width: 70 }} value={s.keep} onChange={(e) => setS({ ...s, keep: e.target.value })} />
            automatic backups
          </label>
        </div>
      )}
      {(keepErr || timeErr) && s.auto && <div className="fb-err">{timeErr || `Keep: ${keepErr}`}</div>}
      <div className="tiny muted" style={{ marginTop: 6, lineHeight: 1.5 }}>Older automatic backups are removed by themselves.</div>
      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 10, gap: 6 }}>
        {dirty && <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setS(data.settings)}>Undo</button>}
        <button className="btn btn-sm btn-primary" disabled={!dirty || busy || (s.auto && !!(keepErr || timeErr))} onClick={saveSettings}>Save</button>
      </div>

      {/* Files */}
      <div className="fb-group" style={{ marginTop: 6 }}>Saved backups {data.files.length > 0 && <span className="muted" style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 500 }}>· {data.files.length} · {size(data.totalSize)}</span>}</div>
      {!data.files.length ? <div className="tiny muted">No backups yet. Click "Back up now" to make the first one.</div> : (
        <div className="table-scroll" style={{ maxHeight: 320, overflowY: 'auto' }}>
          <table className="table">
            <thead><tr><th>Made</th><th>Type</th><th className="r">Size</th><th className="r" aria-label="Actions" /></tr></thead>
            <tbody>
              {data.files.map((f) => (
                <tr key={f.name}>
                  <td><div className="small">{dayLabel(f.date)}, {f.time}</div><div className="tiny muted mono" title={f.name}>{f.name}</div></td>
                  <td><Pill tone={f.kind === 'auto' ? 'gray' : 'blue'}>{f.kind === 'auto' ? 'Automatic' : 'Manual'}</Pill></td>
                  <td className="r small">{size(f.size)}</td>
                  <td className="r" style={{ whiteSpace: 'nowrap' }}>
                    <button className="btn btn-sm" onClick={() => downloadFile(f)} title="Choose the folder and save this backup there">Download</button>{' '}
                    <button className="btn btn-sm btn-ghost" onClick={() => remove(f)} title="Delete this backup">Delete</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <details className="tiny muted" style={{ marginTop: 10, lineHeight: 1.55 }}>
        <summary style={{ cursor: 'pointer' }}>How to restore a backup</summary>
        Restoring replaces everything in the database with the copy, so it is done by the person who manages the server, with the app stopped:
        <code className="mono" style={{ display: 'block', margin: '6px 0', padding: '6px 8px', background: '#f6f6f8', borderRadius: 6, overflowX: 'auto', whiteSpace: 'nowrap' }}>mysql -h &lt;host&gt; -u &lt;user&gt; -p &lt;database&gt; &lt; backup-….sql</code>
        A backup can also be imported with MySQL Workbench (Server &gt; Data Import) or phpMyAdmin (Import). Older backups ending in .sql.gz are compressed: <span className="mono">gunzip -c backup-….sql.gz | mysql …</span><br />
        Backups are saved on the server in <span className="mono">{data.folder}</span>.
      </details>
    </Card>
  );
}

/* ---------------- Audit log: every change an admin made, and what the system did by itself ---------------- */
const GROUP_LABEL = {
  operator: 'Operators', payment: 'Payment', contractor: 'Contractors', settings: 'Settings', project: 'Project',
  shift: 'Shift times', check: 'Checks', list: 'Lists and spellings', tag_writing: 'RFID card', email: 'Email reports',
  export: 'Exports', backup: 'Backups', form: 'Form options', record: 'Refused saves', deny: 'Access refused',
};
const ACTION_LABEL = {
  'operator.add': 'Added an operator', 'operator.update': 'Changed an operator', 'payment.approve': 'Approved a payment',
  'payment.cancel': 'Cancelled a payment', 'payment.rates': 'Changed pay rates', 'contractor.add': 'Added a contractor',
  'contractor.update': 'Changed a contractor', 'settings.update': 'Changed settings', 'project.update': 'Changed the project',
  'shift.update': 'Changed shift times', 'check.toggle': 'Turned a check on/off', 'list.add': 'Added to a list',
  'list.delete': 'Removed from a list', 'tag_writing.toggle': 'Changed RFID card writing', 'email.settings': 'Changed email settings',
  'email.schedule.add': 'Added an email schedule', 'email.schedule.update': 'Changed an email schedule',
  'email.schedule.toggle': 'Turned an email schedule on/off', 'email.schedule.delete': 'Deleted an email schedule',
  'export.download': 'Downloaded an export', 'export.images': 'Downloaded book images', 'backup.create': 'Made a backup',
  'backup.delete': 'Deleted a backup', 'backup.settings': 'Changed backup settings', 'form.option.add': 'Added a form option',
  'record.save_refused': 'A save was refused', deny: 'Access refused',
};
/** What kind of thing was changed (audit_log.entity) */
const ENTITY_LABEL = {
  user: 'Operator', operator: 'Operator', contractor: 'Contractor', pay_payments: 'Payment', pay_rates: 'Pay rates',
  setting: 'Setting', project: 'Project', shift: 'Shift', quality_check: 'Check', email_schedule: 'Email schedule',
  email_settings: 'Email settings', books: 'Book records', backup: 'Backup', form_field: 'Form field',
  publisher: 'Publisher list', author: 'Author list', correction: 'Spelling list',
};
const ROLE_LABEL = { admin: 'Admin', operator: 'Operator', reviewer: 'Reviewer' };
/** The area of the app a change belongs to, from its action (e.g. email.schedule.add -> Email reports) */
const areaOf = (action) => GROUP_LABEL[String(action || '').split('.')[0]] || '—';
const entityLabel = (e) => (e ? ENTITY_LABEL[e] || String(e).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) : '');

const short = (v) => {
  if (v == null || v === '') return '—';
  const t = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return t.length > 80 ? `${t.slice(0, 80)}…` : t;
};
const pairs = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.entries(o) : o == null ? [] : [['value', o]]);

function AuditDetails({ row }) {
  const oldP = pairs(row.old); const newP = pairs(row.new);
  if (!oldP.length && !newP.length) return <span className="tiny muted">No details</span>;
  const oldMap = Object.fromEntries(oldP);
  return (
    <ul className="audit-details">
      {newP.map(([k, v]) => (
        <li key={k}><span className="muted">{k}:</span> {k in oldMap && short(oldMap[k]) !== short(v) ? <><s className="muted">{short(oldMap[k])}</s> → </> : null}<b>{short(v)}</b></li>
      ))}
      {oldP.filter(([k]) => !newP.some(([n]) => n === k)).map(([k, v]) => (
        <li key={`o-${k}`}><span className="muted">{k} (before):</span> {short(v)}</li>
      ))}
    </ul>
  );
}

function AuditLogCard() {
  const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const blank = { group: '', user: '', from: '', to: '' };
  const [f, setF] = useState(blank);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(25);
  const cardRef = useRef(null);
  const set = (k) => (e) => { setF((x) => ({ ...x, [k]: e.target.value })); setPage(1); };
  const dateErr = (f.from && f.from > today) || (f.to && f.to > today) ? 'Dates cannot be in the future.'
    : f.from && f.to && f.to < f.from ? '"To" must be on or after "From".' : null;
  // With a wrong date the dates are left out of the request (the error is shown instead of the table)
  const sent = dateErr ? { ...f, from: '', to: '' } : f;
  const qs = new URLSearchParams({ page: String(page), size: String(size), ...Object.fromEntries(Object.entries(sent).filter(([, v]) => v)) }).toString();
  const { data, error, loading, reload } = useApi(`/admin/audit-log?${qs}`);
  // A filter can leave fewer pages than the one shown: go to the last page there is
  useEffectSL(() => { if (data && page > data.pages) setPage(data.pages); }, [data, page]);
  const any = Object.values(f).some(Boolean);
  return (
    <div ref={cardRef} className="audit-wrap">
      <Card title="Audit log" className="audit-card" right={data && !dateErr ? (
        <span className="row" style={{ gap: 8 }}>
          <span className="tiny muted">{data.total} change{data.total === 1 ? '' : 's'}</span>
          <button className="btn btn-sm btn-ghost" onClick={reload} disabled={loading}>Refresh</button>
        </span>
      ) : null}>
        <p className="small muted" style={{ lineHeight: 1.55, marginBottom: 10 }}>
          Every change made in the admin screens (who, when and what changed), plus automatic backups and saves the system refused. Newest first.
          Record edits and reviews are kept on each record's own history.
        </p>
        <div className="audit-filters">
          <select className="set-input" value={f.group} onChange={set('group')} aria-label="Kind of change">
            <option value="">All kinds of change</option>
            {(data?.groups || Object.keys(GROUP_LABEL)).map((g) => <option key={g} value={g}>{GROUP_LABEL[g] || g}</option>)}
          </select>
          <select className="set-input" value={f.user} onChange={set('user')} aria-label="Done by">
            <option value="">Everyone</option>
            <option value="system">The system (automatic)</option>
            {(data?.people || []).map((p) => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
          </select>
          <label className="small audit-date">From <input type="date" className={`set-input${dateErr ? ' bad' : ''}`} max={today} value={f.from} onChange={set('from')} /></label>
          <label className="small audit-date">To <input type="date" className={`set-input${dateErr ? ' bad' : ''}`} max={today} value={f.to} onChange={set('to')} /></label>
          {any && <button className="btn btn-sm btn-ghost" onClick={() => { setF(blank); setPage(1); }}>Clear</button>}
        </div>
        {dateErr ? <div className="small" role="alert" style={{ color: 'var(--red, #c0392b)' }}>{dateErr}</div>
          : !data ? <Loading error={error} />
          : error ? <div className="small" role="alert" style={{ color: 'var(--red, #c0392b)' }}>{error}</div>
          : !data.rows.length ? <div className="tiny muted">Nothing matches these filters.</div> : (
            <>
              <div className="table-scroll" style={{ opacity: loading ? 0.6 : 1 }}>
                <table className="table audit-table">
                  <colgroup><col className="c-sno" /><col className="c-when" /><col className="c-who" /><col className="c-role" /><col className="c-area" /><col className="c-what" /><col className="c-item" /><col className="c-ip" /><col /></colgroup>
                  <thead><tr><th className="r">S.No</th><th>When</th><th>Who</th><th>Role</th><th>Area</th><th>What</th><th>Item</th><th>IP address</th><th>Details</th></tr></thead>
                  <tbody>
                    {data.rows.map((r, i) => (
                      <tr key={r.id}>
                        <td className="r muted small">{(data.page - 1) * data.size + i + 1}</td>
                        <td className="small">{dayLabel(r.date)}<div className="tiny muted">{r.time}</div></td>
                        <td className="small">{r.by ? <>{r.by.name}<div className="tiny muted mono">{r.by.id}</div></> : <Pill tone="gray">System</Pill>}</td>
                        <td className="small">{r.by ? ROLE_LABEL[r.by.role] || r.by.role || '—' : <span className="muted">Automatic</span>}</td>
                        <td className="small">{areaOf(r.action)}</td>
                        <td className="small">{ACTION_LABEL[r.action] || r.action}</td>
                        <td className="small">{r.entity || r.entityId ? <>{entityLabel(r.entity) || '—'}{r.entityId && <div className="tiny muted mono" style={{ wordBreak: 'break-all' }}>{r.entityId}</div>}</> : <span className="muted">—</span>}</td>
                        <td className="small mono">{r.ip || <span className="muted">—</span>}</td>
                        <td className="tiny"><AuditDetails row={r} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pager page={data.page} pages={data.pages} total={data.total} perPage={data.size} anchor={cardRef}
                onPage={setPage} onPerPage={(n) => { setSize(n); setPage(1); }} />
            </>
          )}
      </Card>
    </div>
  );
}

/* ---------------- System log: errors, refused requests, logins, browser errors and background jobs ---------------- */
const LEVEL_TONE = { error: 'red', warn: 'amber', info: 'gray' };
const LEVEL_LABEL = { error: 'Error', warn: 'Warning', info: 'Info' };
const KIND_LABEL = {
  request: 'Requests', error: 'Server errors', auth: 'Logins and logouts', client: 'Browser errors',
  job: 'Background jobs', system: 'Server and database', console: 'Other server messages',
};
const logWhen = (iso) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });

function SystemLogCard() {
  const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const blank = { level: '', category: '', user: '', from: '', to: '', q: '' };
  const [f, setF] = useState(blank);
  const [typed, setTyped] = useState(''); // search box: sent after a short pause
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(50);
  const [open, setOpen] = useState(null);
  useEffectSL(() => { const t = setTimeout(() => { setF((x) => (x.q === typed.trim() ? x : { ...x, q: typed.trim() })); setPage(1); }, 400); return () => clearTimeout(t); }, [typed]);
  const set = (k) => (e) => { setF((x) => ({ ...x, [k]: e.target.value })); setPage(1); };
  const dateErr = (f.from && f.from > today) || (f.to && f.to > today) ? 'Dates cannot be in the future.'
    : f.from && f.to && f.to < f.from ? '"To" must be on or after "From".' : null;
  const sent = dateErr ? { ...f, from: '', to: '' } : f;
  const filters = Object.fromEntries(Object.entries(sent).filter(([, v]) => v));
  const qs = new URLSearchParams({ page: String(page), size: String(size), ...filters }).toString();
  const csvQs = new URLSearchParams(filters).toString();
  const { data, error, loading, reload } = useApi(`/admin/system-log?${qs}`);
  const any = Object.values(f).some(Boolean) || typed;
  const cardRef = useRef(null);
  return (
    <div ref={cardRef} className="audit-wrap">
    <Card title="System log" className="audit-card" right={data ? (
      <span className="row" style={{ gap: 8 }}>
        {data.last24h.errors > 0 && <Pill tone="red">{data.last24h.errors} error{data.last24h.errors === 1 ? '' : 's'} in 24 h</Pill>}
        {data.last24h.warnings > 0 && <Pill tone="amber">{data.last24h.warnings} warning{data.last24h.warnings === 1 ? '' : 's'} in 24 h</Pill>}
        <button className="btn btn-sm btn-ghost" onClick={reload} disabled={loading}>Refresh</button>
        <DownloadLink className="btn btn-sm" url={`/api/admin/system-log.csv${csvQs ? `?${csvQs}` : ''}`} disabled={!data.total || !!dateErr}
          title={data.total ? 'Download the entries that match the filters (CSV for Excel)' : 'Nothing to download: no entries match'}><IconDownload size={13} /> CSV</DownloadLink>
      </span>
    ) : null}>
      <p className="small muted" style={{ lineHeight: 1.55, marginBottom: 10 }}>
        Everything needed to look into a problem: server errors (with the reference shown to the user), refused and slow requests,
        every change, logins and wrong passwords, errors in the browser, and background jobs (backups, email reports). Kept for {data?.keepDays || 180} days.
        Passwords and file contents are never logged.
      </p>
      <div className="audit-filters">
        <input type="search" className="set-input" style={{ minWidth: 220 }} placeholder="Search message, address, reference, IP" value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Search the system log" maxLength={100} />
        <select className="set-input" value={f.level} onChange={set('level')} aria-label="Level">
          <option value="">All levels</option>
          <option value="error">Errors</option>
          <option value="warn">Warnings</option>
          <option value="info">Info</option>
        </select>
        <select className="set-input" value={f.category} onChange={set('category')} aria-label="Kind">
          <option value="">All kinds</option>
          {(data?.categories || Object.keys(KIND_LABEL)).map((k) => <option key={k} value={k}>{KIND_LABEL[k] || k}</option>)}
        </select>
        <select className="set-input" value={f.user} onChange={set('user')} aria-label="User">
          <option value="">Everyone</option>
          {(data?.users || []).map((u) => <option key={u.id} value={u.id}>{u.name || u.id}</option>)}
        </select>
        <label className="small audit-date">From <input type="date" className={`set-input${dateErr ? ' bad' : ''}`} max={today} value={f.from} onChange={set('from')} /></label>
        <label className="small audit-date">To <input type="date" className={`set-input${dateErr ? ' bad' : ''}`} max={today} value={f.to} onChange={set('to')} /></label>
        {any && <button className="btn btn-sm btn-ghost" onClick={() => { setF(blank); setTyped(''); setPage(1); }}>Clear</button>}
      </div>
      {dateErr ? <div className="small" role="alert" style={{ color: 'var(--red, #c0392b)' }}>{dateErr}</div>
        : !data ? <Loading error={error} />
        : !data.rows.length ? <div className="tiny muted">{any ? 'Nothing matches these filters.' : 'No entries yet.'}</div> : (
          <>
            <div className="table-scroll" style={{ opacity: loading ? 0.6 : 1 }}>
              <table className="table audit-table syslog-table">
                <colgroup><col style={{ width: 56 }} /><col style={{ width: 150 }} /><col style={{ width: 90 }} /><col style={{ width: 130 }} /><col /><col style={{ width: 150 }} /><col style={{ width: 90 }} /></colgroup>
                <thead><tr><th className="r">S.No</th><th>When</th><th>Level</th><th>Kind</th><th>Message</th><th>Who</th><th>Reference</th></tr></thead>
                <tbody>
                  {data.rows.map((r, i) => (
                    <Fragment key={r.id}>
                      <tr className={`clickable ${open === r.id ? 'hl' : ''}`} onClick={() => setOpen(open === r.id ? null : r.id)} title="Click for the details">
                        <td className="r muted">{(data.page - 1) * data.size + i + 1}</td>
                        <td className="small">{logWhen(r.at)}</td>
                        <td><Pill tone={LEVEL_TONE[r.level]}>{LEVEL_LABEL[r.level] || r.level}</Pill></td>
                        <td className="small">{KIND_LABEL[r.category] || r.category}</td>
                        <td className="small">{r.message}{r.path && <div className="tiny muted mono">{r.method ? `${r.method} ` : ''}{r.path}{r.status ? ` → ${r.status}` : ''}{r.ms != null ? ` · ${r.ms} ms` : ''}</div>}</td>
                        <td className="small">{r.user ? <>{r.user.name}<div className="tiny muted">{r.user.role || ''}{r.ip ? ` · ${r.ip}` : ''}</div></> : <span className="tiny muted">{r.ip || '—'}</span>}</td>
                        <td className="small mono">{r.ref || '—'}</td>
                      </tr>
                      {open === r.id && (
                        <tr className="att-detail"><td colSpan={7}>
                          {r.details ? <pre className="syslog-details">{JSON.stringify(r.details, null, 2)}</pre> : <span className="tiny muted">No more details.</span>}
                        </td></tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager page={data.page} pages={data.pages} total={data.total} perPage={data.size} anchor={cardRef} onPage={setPage} onPerPage={(n) => { setSize(n); setPage(1); }} />
          </>
        )}
    </Card>
    </div>
  );
}
