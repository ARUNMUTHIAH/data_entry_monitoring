import { useEffect, useState } from 'react';
import { api, useApi } from '../../api.js';
import { Card, Loading, PasswordInput, Pill, Toggle, useToast } from '../../components/ui.jsx';

/**
 * Settings > Email reports
 *   1. Mail settings: SMTP server, login, sender email and the receivers' email addresses
 *   2. Email schedule: one schedule in four steps (how often, time, reports, sent to the receivers), one on/off switch
 *   3. Sent emails (log)
 */
export default function EmailReports() {
  const { data, error, setData } = useApi('/admin/email');
  // What is typed in Mail settings but not saved yet: the schedule says to save it first
  const [typed, setTyped] = useState({ dirty: false, receivers: [] });
  if (!data) return <Loading error={error} />;
  return (
    <div className="page">
      <div className="grid email-grid" style={{ alignItems: 'start' }}>
        <MailServerCard data={data} setData={setData} onTyped={setTyped} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
          <ScheduleCard data={data} setData={setData} typed={typed} />
          <LogCard log={data.log} />
        </div>
      </div>
    </div>
  );
}

/* ===================================================================== Mail settings (SMTP) */
const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
const splitEmails = (t) => String(t || '').split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);

const DEFAULT_PORT = { starttls: 587, ssl: 465, none: 25 };
const SECURITY_LABEL = { starttls: 'STARTTLS (587)', ssl: 'SSL / TLS (465)', none: 'None' };

/** Mail settings: SMTP server, login, sender and the receivers. Saved together with one button. */
function MailServerCard({ data, setData, onTyped }) {
  const toast = useToast();
  const saved = data.settings;
  const fromSaved = (s) => ({
    host: s.host, port: String(s.port), security: s.security, username: s.username, password: '',
    fromEmail: s.fromEmail, receiversText: s.receivers.join('\n'),
  });
  const [v, setV] = useState(() => fromSaved(saved));
  const [busy, setBusy] = useState('');
  const set = (k) => (e) => setV({ ...v, [k]: e.target.value });
  const receivers = splitEmails(v.receiversText);
  const wrong = receivers.find((x) => !EMAIL_RE.test(x));
  const dirty = JSON.stringify({ ...v, password: '' }) !== JSON.stringify(fromSaved(saved)) || !!v.password;
  const body = (patch = {}) => ({
    host: v.host.trim(), port: Number(v.port), security: v.security, username: v.username.trim(),
    password: v.password, fromEmail: v.fromEmail.trim() || v.username.trim(), receivers, enabled: saved.enabled, ...patch,
  });
  const typedKey = `${dirty}|${receivers.join(',')}`;
  useEffect(() => { onTyped?.({ dirty, receivers }); }, [typedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (patch = {}) => {
    if (wrong) { toast.error(`Receivers: "${wrong}" is not an email address.`, { title: 'Not saved' }); return; }
    setBusy('save');
    try {
      const r = await api.put('/admin/email/settings', body(patch));
      setData(r);
      setV(fromSaved(r.settings));
      toast.success(patch.enabled !== undefined ? `Automatic reports turned ${patch.enabled ? 'on' : 'off'}.` : 'Mail settings saved.', { title: 'Saved' });
    } catch (e) { toast.error(e.message, { title: 'Not saved' }); }
    setBusy('');
  };
  const test = async () => {
    setBusy('test');
    try {
      const r = await api.post('/admin/email/test', { settings: body() });
      toast.success(`Test email sent to ${r.to.join(', ')}. Check the inbox (and spam).`, { title: 'Sent' });
    } catch (e) { toast.error(e.message, { title: 'Test email not sent' }); }
    setBusy('');
    api.get('/admin/email').then(setData).catch(() => {});
  };
  const gmail = /(^|\.)(gmail|googlemail)\.com$/i.test(v.host.trim());

  return (
    <Card title="Mail settings (SMTP)">
      {/* Turning automatic emails on or off is done with the switch in Email schedule */}
      <div className="fb-group" style={{ paddingTop: 0 }}>SMTP server</div>
      <div className="row" style={{ gap: 6, alignItems: 'flex-end' }}>
        <div className="fb-row" style={{ flex: '1 1 60%' }}><label className="small">Server</label><input className="fb-input" value={v.host} onChange={set('host')} placeholder="smtp.gmail.com" autoComplete="off" /></div>
        <div className="fb-row" style={{ flex: '0 0 84px' }}><label className="small">Port</label><input className="fb-input" inputMode="numeric" value={v.port} onChange={(e) => setV({ ...v, port: e.target.value.replace(/\D/g, '').slice(0, 5) })} placeholder="587" /></div>
      </div>
      <div className="fb-row">
        <label className="small">Security</label>
        <select className="fb-input" value={v.security} onChange={(e) => setV({ ...v, security: e.target.value, port: String(DEFAULT_PORT[e.target.value]) })}>
          {Object.entries(SECURITY_LABEL).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
      </div>
      <div className="fb-row"><label className="small">Username</label><input className="fb-input" value={v.username} onChange={set('username')} placeholder="reports.library@gmail.com" autoComplete="off" /></div>
      <div className="fb-row">
        <label className="small">Password {saved.hasPassword && <Pill tone="green">saved</Pill>}</label>
        <PasswordInput className="fb-input mono" value={v.password} onChange={set('password')} autoComplete="new-password"
          placeholder={saved.hasPassword ? 'Leave empty to keep the saved password' : gmail ? '16-letter Gmail App password' : 'SMTP password'} />
        {gmail && <div className="tiny muted" style={{ marginTop: 3 }}>Gmail needs an App password (Google account › Security › App passwords), not the normal password.</div>}
      </div>
      <div className="fb-row"><label className="small">Sender email <span className="muted">(empty = the username)</span></label><input className="fb-input" type="email" value={v.fromEmail} onChange={set('fromEmail')} placeholder={v.username || 'reports.library@gmail.com'} autoComplete="off" /></div>

      <div className="fb-group">Receivers <span className="muted" style={{ fontWeight: 400 }}>({receivers.length})</span></div>
      <textarea className="fb-input" rows={4} value={v.receiversText} onChange={set('receiversText')} placeholder={'librarian@gmail.com\nprincipal@college.edu'} />
      {wrong ? <div className="fb-err" style={{ marginTop: 4 }}>"{wrong}" is not an email address.</div>
        : <div className="tiny muted" style={{ marginTop: 4 }}>One per line, or separated by commas. The reports are sent to these addresses.</div>}

      <div className="row" style={{ gap: 6, justifyContent: 'flex-end', marginTop: 12 }}>
        <button className="btn btn-sm" disabled={!!busy || !receivers.length || !!wrong} onClick={test} title="Send a short test email to the receivers, with the settings above">{busy === 'test' ? 'Sending…' : 'Send test'}</button>
        <button className="btn btn-sm btn-primary" disabled={!!busy || !dirty} onClick={() => save()}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
      </div>
    </Card>
  );
}

/* ===================================================================== One simple schedule */
// Each email covers: every day -> that day, every week -> last week (Mon to Sun), every month -> last month
const PERIOD_OF = { daily: 'today', weekly: 'last_week', monthly: 'last_month' };
const COVERS = { daily: 'that day', weekly: 'last week (Mon to Sun)', monthly: 'last month' };
const NAME_OF = { daily: 'Daily report', weekly: 'Weekly report', monthly: 'Monthly report' };
const DEFAULT_REPORTS = ['daily', 'work'];

function ScheduleCard({ data, setData, typed = { dirty: false, receivers: [] } }) {
  const toast = useToast();
  const s = data.schedules[0] || null; // the one schedule (the first, if several were made before)
  const receivers = data.settings.receivers;
  const fromSaved = () => ({
    frequency: s?.frequency || 'daily',
    weekDay: s?.frequency === 'weekly' ? s.days[0] || 'Mon' : 'Mon',
    monthDay: s?.frequency === 'monthly' ? s.monthDay : 1,
    time: s?.time || '18:00',
    reports: s?.reports?.length ? s.reports : DEFAULT_REPORTS,
    formats: s?.formats?.length ? s.formats.filter((x) => x === 'pdf' || x === 'xlsx') : ['pdf'],
  });
  const [v, setV] = useState(fromSaved);
  const [busy, setBusy] = useState('');
  const on = !!s?.enabled && data.settings.enabled;
  const dirty = JSON.stringify(v) !== JSON.stringify(fromSaved());
  const toggleIn = (k, item) => setV({ ...v, [k]: v[k].includes(item) ? v[k].filter((x) => x !== item) : [...v[k], item] });

  const body = (enabled) => ({
    name: NAME_OF[v.frequency], enabled, frequency: v.frequency, time: v.time,
    days: v.frequency === 'weekly' ? [v.weekDay] : [], monthDay: v.monthDay, period: PERIOD_OF[v.frequency],
    reports: v.reports, formats: v.formats, inBody: true, recipients: '', cc: '', bcc: '', subject: '', message: s?.message || '',
  });
  const check = () => {
    if (!v.reports.length) return 'Tick at least one report.';
    if (!v.formats.length) return 'Tick PDF or Excel (or both).';
    if (!receivers.length) return 'Add receiver emails in Mail settings first.';
    return null;
  };
  // Saves the schedule. "enabled" also turns automatic sending on or off in Mail settings: one switch for both.
  const save = async (enabled) => {
    const problem = check();
    if (problem) { toast.error(problem, { title: 'Not saved' }); return; }
    setBusy('save');
    try {
      let r = s ? await api.put(`/admin/email/schedules/${s.id}`, body(enabled)) : await api.post('/admin/email/schedules', body(enabled));
      if (enabled !== data.settings.enabled) r = await api.put('/admin/email/settings', { enabled });
      setData(r);
      toast.success(enabled ? 'Reports will be emailed automatically.' : 'Saved. Automatic emails are off.', { title: 'Saved' });
    } catch (e) { toast.error(e.message, { title: 'Not saved' }); }
    setBusy('');
  };
  const sendNow = async () => {
    if (!s || dirty) { toast.error('Save the schedule first.', { title: 'Not sent' }); return; }
    if (!window.confirm(`Send the report now to ${receivers.join(', ')}?`)) return;
    setBusy('send');
    try {
      const r = await api.post(`/admin/email/schedules/${s.id}/send`);
      setData(r.overview);
      toast.success(`Sent to ${r.to}.`, { title: 'Sent' });
    } catch (e) { toast.error(e.message, { title: 'Not sent' }); }
    setBusy('');
  };

  const reportTitle = (k) => data.reports.find((r) => r.key === k)?.title || k;
  const whenText = v.frequency === 'daily' ? 'Every day' : v.frequency === 'weekly' ? `Every ${v.weekDay}` : v.monthDay ? `Every month on day ${v.monthDay}` : 'On the last day of every month';
  return (
    <Card title="Email schedule">
      <div className="check-row" style={{ paddingTop: 0 }}>
        <Toggle on={on} disabled={!!busy} onChange={(x) => save(x)} />
        <div>
          <div className="small bold">{on ? 'On: reports are emailed automatically' : 'Off'}</div>
          <div className="tiny muted" style={{ marginTop: 2 }}>
            {on && s?.next ? <>Next email: <b>{s.next}</b></> : 'Turn on to email the reports automatically.'}
            {s?.lastStatus === 'sent' && <> · last sent {s.lastSent}</>}
          </div>
          {s?.lastStatus === 'failed' && <div className="tiny" style={{ color: 'var(--red)', marginTop: 2 }}>Last email failed: {s.lastError}</div>}
        </div>
      </div>

      <div className="sched-step">
        <div className="sched-q">1. How often?</div>
        <div className="seg">
          {[['daily', 'Every day'], ['weekly', 'Every week'], ['monthly', 'Every month']].map(([k, label]) => (
            <button type="button" key={k} className={v.frequency === k ? 'on' : ''} onClick={() => setV({ ...v, frequency: k })}>{label}</button>
          ))}
        </div>
        {v.frequency === 'weekly' && (
          <div className="row" style={{ gap: 4, flexWrap: 'wrap', marginTop: 8 }}>
            {data.days.map((d) => <button type="button" key={d} className={`btn btn-sm ${v.weekDay === d ? 'btn-primary' : ''}`} onClick={() => setV({ ...v, weekDay: d })}>{d}</button>)}
          </div>
        )}
        {v.frequency === 'monthly' && (
          <select className="fb-input" style={{ marginTop: 8, maxWidth: 220 }} value={v.monthDay} onChange={(e) => setV({ ...v, monthDay: Number(e.target.value) })}>
            {Array.from({ length: 28 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>On day {d}</option>)}
            <option value={0}>On the last day</option>
          </select>
        )}
      </div>

      <div className="sched-step">
        <div className="sched-q">2. At what time?</div>
        <input className="fb-input" type="time" value={v.time} onChange={(e) => setV({ ...v, time: e.target.value })} style={{ maxWidth: 140 }} />
        <div className="tiny muted" style={{ marginTop: 4 }}>Library time ({data.timezone}). Each email covers {COVERS[v.frequency]}.</div>
      </div>

      <div className="sched-step">
        <div className="sched-q">3. Which reports?</div>
        <div className="sched-chips">
          {data.reports.map((r) => (
            <label key={r.key} className={`sched-chip ${v.reports.includes(r.key) ? 'on' : ''}`} title={r.question}>
              <input type="checkbox" checked={v.reports.includes(r.key)} onChange={() => toggleIn('reports', r.key)} /> {r.title}
            </label>
          ))}
        </div>
        <div className="row" style={{ gap: 14, marginTop: 8 }}>
          <span className="small muted">Attach as</span>
          <label className="fb-check small" style={{ margin: 0 }}><input type="checkbox" checked={v.formats.includes('pdf')} onChange={() => toggleIn('formats', 'pdf')} /> PDF</label>
          <label className="fb-check small" style={{ margin: 0 }}><input type="checkbox" checked={v.formats.includes('xlsx')} onChange={() => toggleIn('formats', 'xlsx')} /> Excel</label>
        </div>
      </div>

      <div className="sched-step">
        <div className="sched-q">4. Sent to</div>
        <div className="small" style={{ wordBreak: 'break-word' }}>
          {receivers.length ? receivers.join(', ') : typed.receivers.length
            ? <span style={{ color: 'var(--red)' }}>{typed.receivers.join(', ')} not saved yet. Click <b>Save</b> under Mail settings first.</span>
            : <span style={{ color: 'var(--red)' }}>No receivers yet. Add them in Mail settings and click Save there.</span>}
        </div>
        {receivers.length > 0 && typed.dirty && <div className="tiny" style={{ color: 'var(--red)', marginTop: 2 }}>Mail settings have changes that are not saved. Click Save there first.</div>}
        <div className="tiny muted" style={{ marginTop: 2 }}>The receivers in Mail settings.</div>
      </div>

      <div className="fb-note" style={{ marginTop: 12 }}>
        <b>{whenText}</b> at <b>{v.time}</b>: {v.reports.map(reportTitle).join(', ') || 'no reports'}{v.formats.length ? ` (${v.formats.map((x) => (x === 'pdf' ? 'PDF' : 'Excel')).join(' + ')})` : ''} to {receivers.length} {receivers.length === 1 ? 'receiver' : 'receivers'}.
      </div>

      <div className="row" style={{ gap: 6, justifyContent: 'flex-end', marginTop: 12 }}>
        <button className="btn btn-sm" disabled={!!busy || !s || dirty} onClick={sendNow} title={!s || dirty ? 'Save first' : 'Send the email now'}>{busy === 'send' ? 'Sending…' : 'Send now'}</button>
        <button className="btn btn-sm btn-primary" disabled={!!busy || (!dirty && !!s)} onClick={() => save(s ? on : true)}>{busy === 'save' ? 'Saving…' : s ? 'Save' : 'Save and turn on'}</button>
      </div>
    </Card>
  );
}

/* ===================================================================== Log */
function LogCard({ log }) {
  return (
    <Card title="Sent emails" right="last 40">
      {!log.length ? <div className="small muted">Nothing sent yet.</div> : (
        <div style={{ overflowX: 'auto', maxHeight: 340, overflowY: 'auto' }}>
          <table className="table">
            <thead><tr><th>When</th><th>Schedule</th><th>To</th><th>Period</th><th>Result</th></tr></thead>
            <tbody>
              {log.map((l) => (
                <tr key={l.id}>
                  <td className="small" style={{ whiteSpace: 'nowrap' }}>{l.at}<div className="tiny muted">{l.kind === 'scheduled' ? 'Scheduler' : `${l.kind === 'test' ? 'Test' : 'Send now'} · ${l.by}`}</div></td>
                  <td className="small">{l.schedule || <span className="muted">(deleted)</span>}<div className="tiny muted">{l.subject}</div></td>
                  <td className="small" style={{ maxWidth: 220, wordBreak: 'break-word' }}>{l.to}</td>
                  <td className="small" style={{ whiteSpace: 'nowrap' }}>{l.period || '—'}</td>
                  <td className="small">{l.status === 'sent' ? <Pill tone="green">Sent</Pill> : <><Pill tone="red">Failed</Pill><div className="tiny muted" style={{ maxWidth: 240 }}>{l.error}</div></>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
