import { useEffect, useRef, useState } from 'react';
import { api, download, pickSaveFile, saveToFile, useApi } from '../../api.js';
import { Card, Loading, Pill, Toggle, useToast } from '../../components/ui.jsx';
import { idleLabel } from '../../components/IdleLogout.jsx';

/* Settings > Security & backups: auto logout when idle, and database backups (now and on a schedule) */
export default function SecurityBackups() {
  return (
    <div className="page">
      <div className="grid sb-grid" style={{ alignItems: 'start' }}>
        <AutoLogoutCard />
        <BackupsCard />
      </div>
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
        An auto logout does not end an operator's shift: logging in again the same day carries on.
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
    try { target = await pickSaveFile(`backup-${new Date().toISOString().slice(0, 10)}.sql.gz`); } catch (e) { toast.error(e.message, { title: 'Cannot save there' }); return; }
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
      const target = await pickSaveFile(f.name);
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
        <code className="mono" style={{ display: 'block', margin: '6px 0', padding: '6px 8px', background: '#f6f6f8', borderRadius: 6, overflowX: 'auto', whiteSpace: 'nowrap' }}>gunzip -c backup-….sql.gz | mysql -h &lt;host&gt; -u &lt;user&gt; -p &lt;database&gt;</code>
        Backups are saved on the server in <span className="mono">{data.folder}</span>.
      </details>
    </Card>
  );
}
