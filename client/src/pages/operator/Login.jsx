import { useEffect, useRef, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { api, currentUser, fmtUS, homeFor, saveSession, useApi } from '../../api.js';
import { Logo, PasswordInput } from '../../components/ui.jsx';
import { IconCheck, IconGear } from '../../components/Icons.jsx';
import { clearLogoutReason, idleLabel, markActivity, peekLogoutReason } from '../../components/IdleLogout.jsx';

// One login for everyone: the username and password decide which side opens.
const fmtTime = (h) => { const hh = Math.floor(h); const mm = Math.round((h - hh) * 60); return `${((hh + 11) % 12) + 1}:${String(mm).padStart(2, '0')} ${hh >= 12 ? 'pm' : 'am'}`; };

export default function Login() {
  const { data: info } = useApi('/login-info');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [forgotOpen, setForgotOpen] = useState(false);
  const [dbOpen, setDbOpen] = useState(false);
  const { data: dbStatus } = useApi('/db-settings/status');
  const dbDown = dbStatus && !dbStatus.connected;
  // After an auto logout: say why (shown once)
  const [notice] = useState(() => {
    const r = peekLogoutReason();
    return r?.kind === 'idle' ? `You were logged out because the screen was not used for ${idleLabel(r.minutes)}. Log in again to carry on.` : '';
  });
  useEffect(() => { clearLogoutReason(); }, []);
  const passwordRef = useRef(null);
  const usernameRef = useRef(null);

  // Enter in the username box moves to the password box (or logs in if the password is already typed)
  const onUsernameKey = (e) => {
    if (e.key === 'Enter' && username.trim() && !password) { e.preventDefault(); setError(''); passwordRef.current?.focus(); }
  };
  const navigate = useNavigate();

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    // Check the fields here first, and put the cursor where something is missing
    if (!username.trim()) { setError('Enter your username.'); usernameRef.current?.focus(); return; }
    if (!password) { setError('Enter your password.'); passwordRef.current?.focus(); return; }
    setBusy(true); setError('');
    try {
      const { token, user } = await api.post('/auth/login', { username, password });
      saveSession({ token, user });
      markActivity(); // the auto logout counts from now
      navigate(homeFor(user.role), { replace: true });
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };

  // Already logged in: go straight to this user's side
  const me = currentUser();
  if (me) return <Navigate to={homeFor(me.role)} replace />;

  const i = info || {};
  const pct = i.totalBooks ? ((i.entered / i.totalBooks) * 100).toFixed(1) : null;
  const lateBy = i.lateAfter != null && i.now > i.lateAfter ? Math.round((i.now - i.shiftStart) * 60) : 0;

  return (
    <div className="login-wrap">
      {/* Top right: database settings (guarded by the settings key) */}
      <button type="button" className="login-gear" onClick={() => setDbOpen(true)} title="Database settings" aria-label="Database settings">
        <IconGear size={18} />
        {dbDown && <span className="dot" aria-hidden="true" />}
      </button>
      {/* Left: what the user is logging in to */}
      <section className="login-left">
        <div className="login-left-inner">
          <div className="login-brand">
            <Logo size={38} />
            <div>
              <div className="login-brand-name">2CQR Book Entry</div>
              <div className="login-brand-sub">{i.projectName || ''}</div>
            </div>
          </div>

          <div className="login-hero">
            <span className="login-eyebrow">Book entry project</span>
            <h1>Welcome. Log in to start your work.</h1>
            <p>Operators go straight to their shift and new book records. Admins go to the dashboard, review queue and reports.</p>
            <div className="login-facts">
              <Fact k="Shift" v={i.shift || '…'} />
              <Fact k="Project" v={info ? `Day ${i.day}${i.totalDays ? ` of ${i.totalDays}` : ''}` : '…'} s={i.projectName || ''} />
              <Fact k="Books entered, whole project" v={info ? fmtUS(i.entered) : '…'} s={`by all operators so far${i.totalBooks ? ` · of ${fmtUS(i.totalBooks)} (${pct}%)` : ''}`} />
            </div>
          </div>

          <div className="login-checks">
            <div className="section-label">Recorded against your name</div>
            <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
              {['Login and logout time', 'Breaks', 'Every record saved', 'Every decision logged'].map((c) => <span key={c} className="ok-chip"><IconCheck size={11} /> {c}</span>)}
            </div>
          </div>
        </div>
      </section>
      {/* Right: the login form */}
      <section className="login-right">
        <div className="login-panel">
          {/* method=post: even if the script fails to load, a password never goes into the address (GET) */}
          <form className="login-card" method="post" action="/login" onSubmit={submit}>
            <h2 className="login-title">Log in</h2>
            <p className="login-sub">Use the username and password given to you. The right screens open for your login.</p>

            <div className="fld login-fld">
              <label htmlFor="uname">Username</label>
              <input id="uname" ref={usernameRef} onKeyDown={onUsernameKey} value={username} onChange={(e) => setUsername(e.target.value)} placeholder="Your username" autoComplete="username" autoFocus autoCapitalize="none" spellCheck={false} />
            </div>
            <div className="fld login-fld" style={{ marginBottom: 0 }}>
              <label htmlFor="pwd">Password</label>
              <PasswordInput id="pwd" ref={passwordRef} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Enter your password" autoComplete="current-password" />
              <div className="login-forgot-row">
                <button type="button" className="login-forgot" onClick={() => setForgotOpen(true)}>Forgot password?</button>
              </div>
            </div>

            {dbDown && <div className="login-error" role="alert">The app cannot reach its database, so nobody can log in. An admin can fix it with the gear button (top right).</div>}
            {notice && !error && <div className="login-info" role="status">{notice}</div>}
            {error && <div className="login-error">{error}</div>}

            <button className="btn btn-primary login-submit" disabled={busy}>
              {busy ? 'Checking…' : 'Log in'}
            </button>

            {info?.shiftStart != null && (
              <p className="login-note">
                Now <b>{fmtTime(i.now)}</b>.{' '}
                {lateBy > 0 ? `Shift started at ${fmtTime(i.shiftStart)}. An operator logging in now shows as ${lateBy} minutes late.` : `Shift starts at ${fmtTime(i.shiftStart)}. For operators, logging in starts the shift.`}
              </p>
            )}
          </form>
          <p className="login-foot">Your login is personal. Do not share it.</p>
        </div>
      </section>
      {dbOpen && <DbSettingsModal onClose={() => setDbOpen(false)} onSaved={() => window.location.reload()} />}
      {forgotOpen && <ForgotPasswordModal onClose={() => { setForgotOpen(false); passwordRef.current?.focus(); }} />}
    </div>
  );
}

const Fact = ({ k, v, s }) => (
  <div className="login-fact">
    <div className="section-label" style={{ fontSize: 9.5 }}>{k}</div>
    <div className="v">{v}</div>
    <div className="s">{s}</div>
  </div>
);

/** Passwords are set only by the admin (no email reset), so this explains whom to ask. Esc, ×, OK or a click outside closes it. */
function ForgotPasswordModal({ onClose }) {
  const okRef = useRef(null);
  useEffect(() => {
    okRef.current?.focus();
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal forgot-modal" role="dialog" aria-modal="true" aria-labelledby="forgot-title" aria-describedby="forgot-text">
        <button type="button" className="modal-x" onClick={onClose} aria-label="Close" title="Close">×</button>
        <div className="forgot-icon" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
        </div>
        <h2 id="forgot-title">Forgot your password?</h2>
        <p id="forgot-text" className="forgot-text">Passwords are not reset by email. <b>Ask your admin</b> to set a new password for you, then log in with it.</p>
        <button ref={okRef} type="button" className="btn btn-primary forgot-ok" onClick={onClose}>OK, got it</button>
      </div>
    </div>
  );
}

/**
 * Database settings, from the gear button. First the settings key (DB_SETTINGS_KEY in server/.env, or Admin@123
 * when that is not set), then the connection: server, port, user, password, database name.
 */
function DbSettingsModal({ onClose, onSaved }) {
  const [key, setKey] = useState('');
  const [form, setForm] = useState(null); // shown after the key is accepted
  const [hint, setHint] = useState({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [ok, setOk] = useState('');
  const [saved, setSaved] = useState(false); // saved: closing reloads the page, so it uses the new database
  const [using, setUsing] = useState(null); // { host, database } the app uses now (not what is typed in the form)
  const [needAdmin, setNeedAdmin] = useState(false); // the typed database is new: ask for its first "admin" password
  const [adminPassword, setAdminPassword] = useState('');
  const [failed, setFailed] = useState(''); // which button the error is from: test | save
  const keyRef = useRef(null);
  const close = () => (saved ? onSaved() : onClose());
  useEffect(() => {
    keyRef.current?.focus();
    const onKey = (e) => { if (e.key === 'Escape' && !busy) close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, busy, saved]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (k) => (e) => {
    setForm((f) => ({ ...f, [k]: e.target.value })); setOk(''); setError('');
    if (k !== 'password') setNeedAdmin(false); // another server or database: test again to know if it is new
  };

  const unlock = async (e) => {
    e.preventDefault();
    if (busy) return;
    if (!key) { setError('Enter the settings key.'); keyRef.current?.focus(); return; }
    setBusy('unlock'); setError('');
    try {
      const r = await api.post('/db-settings/unlock', { key });
      setForm({ host: r.host, port: String(r.port), user: r.user, password: '', database: r.database });
      setHint({ hasPassword: r.hasPassword, connected: r.connected });
      setUsing({ host: r.host, database: r.database });
    } catch (err) { setError(err.message); } finally { setBusy(''); }
  };

  const run = (what) => async (e) => {
    e?.preventDefault();
    if (busy) return;
    setBusy(what); setError(''); setOk('');
    try {
      const r = await api.post(`/db-settings/${what}`, { key, ...form, adminPassword: needAdmin ? adminPassword : undefined });
      setOk(r.message);
      if (what === 'test') setNeedAdmin(!!r.isNew);
      if (what === 'save') {
        setSaved(true);
        setNeedAdmin(false); setAdminPassword('');
        setUsing({ host: form.host.trim(), database: form.database.trim() });
        // What the app says now, after the change
        const st = await api.get('/db-settings/status').catch(() => null);
        setHint((h) => ({ ...h, connected: st ? !!st.connected : true }));
      }
    } catch (err) {
      setError(err.message);
      setFailed(what);
      if (err.data?.needsAdminPassword) setNeedAdmin(true);
      if (what === 'save') {
        // Nothing changed: still the database it used before
        const cur = err.data?.current;
        if (cur) { setUsing({ host: cur.host, database: cur.database }); setHint((h) => ({ ...h, connected: !!cur.connected })); }
        else {
          const st = await api.get('/db-settings/status').catch(() => null);
          if (st) setHint((h) => ({ ...h, connected: !!st.connected }));
        }
      }
    } finally { setBusy(''); }
  };

  return (
    <div className="overlay">
      <div className="modal dbset-modal" role="dialog" aria-modal="true" aria-labelledby="dbset-title">
        <button type="button" className="modal-x" onClick={close} disabled={!!busy} aria-label="Close" title="Close">×</button>
        <h2 id="dbset-title">Database settings</h2>
        {!form ? (
          <form onSubmit={unlock}>
            <p className="small" style={{ marginTop: 8, lineHeight: 1.55 }}>
              Only for the person who manages the server. Enter the <b>settings key</b> to see and change where the app keeps its data.
            </p>
            <div className="fld login-fld" style={{ marginTop: 12 }}>
              <label htmlFor="dbkey">Settings key</label>
              <PasswordInput id="dbkey" ref={keyRef} value={key} onChange={(e) => { setKey(e.target.value); setError(''); }} placeholder="Settings key" autoComplete="off" />
            </div>
            {error && <div className="login-error">{error}</div>}
            <div className="row" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button type="button" className="btn" onClick={onClose}>Cancel</button>
              <button className="btn btn-primary" disabled={!!busy}>{busy ? 'Checking…' : 'Continue'}</button>
            </div>
          </form>
        ) : (
          <form onSubmit={run('save')}>
            <div className={`dbset-status ${hint.connected ? 'on' : 'off'}`} role="status">
              <span className="dot" aria-hidden="true" />
              {hint.connected ? 'Connected' : 'Not connected'}
              <span className="tiny muted" style={{ fontWeight: 400, marginLeft: 'auto' }}>{hint.connected ? (using ? `Using "${using.database}" on ${using.host}` : 'The app is using its database.') : 'Nobody can log in until it is connected.'}</span>
            </div>
            <p className="small" style={{ marginTop: 8, lineHeight: 1.55 }}>
              Saving checks the connection first; nothing changes if it fails. Everyone logged in must log in again after a change.
            </p>
            <div className="dbset-grid" style={{ marginTop: 12 }}>
              <div className="fld login-fld">
                <label htmlFor="dbhost">Server (host)</label>
                <input id="dbhost" value={form.host} onChange={set('host')} placeholder="localhost" autoCapitalize="none" spellCheck={false} />
              </div>
              <div className="fld login-fld">
                <label htmlFor="dbport">Port</label>
                <input id="dbport" value={form.port} onChange={set('port')} placeholder="3306" inputMode="numeric" />
              </div>
            </div>
            <div className="fld login-fld">
              <label htmlFor="dbuser">User</label>
              <input id="dbuser" value={form.user} onChange={set('user')} autoComplete="off" autoCapitalize="none" spellCheck={false} />
            </div>
            <div className="fld login-fld">
              <label htmlFor="dbpass">Password</label>
              <PasswordInput id="dbpass" value={form.password} onChange={set('password')} autoComplete="new-password"
                placeholder={hint.hasPassword ? 'Leave empty to keep the current password' : 'Database password'} />
            </div>
            <div className="fld login-fld" style={{ marginBottom: 0 }}>
              <label htmlFor="dbname">Database name</label>
              <input id="dbname" value={form.database} onChange={set('database')} autoCapitalize="none" spellCheck={false} />
            </div>
            {needAdmin && (
              <div className="fld login-fld" style={{ marginTop: 12, marginBottom: 0 }}>
                <label htmlFor="dbadminpw">Password for the first "admin" login</label>
                <PasswordInput id="dbadminpw" value={adminPassword} onChange={(e) => { setAdminPassword(e.target.value); setError(''); }} autoComplete="new-password"
                  placeholder="This database is new: choose the admin password" />
                <div className="tiny muted" style={{ marginTop: 4 }}>At least 8 characters, with a capital letter, a small letter, a digit and a special character.</div>
              </div>
            )}
            {busy && <div className="dbset-wait" role="status">{busy === 'save' ? 'Connecting and opening the database…' : 'Testing the connection…'} This can take up to a minute when the database is on another server.</div>}
            {error && <div className="login-error" role="alert"><b>{failed === 'test' ? 'Test failed.' : 'Not saved.'}</b> {error}</div>}
            {ok && !busy && <div className="dbset-ok" role="status"><b>{saved ? 'Connected.' : 'Connection works.'}</b> {ok}{saved ? ' Click Done to log in.' : ' Click Save to use these settings.'}</div>}
            <div className="row" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
              <button type="button" className={saved ? 'btn btn-primary' : 'btn'} onClick={close} disabled={!!busy}>{saved ? 'Done' : 'Close'}</button>
              <button type="button" className="btn" onClick={run('test')} disabled={!!busy}>{busy === 'test' ? 'Testing…' : 'Test connection'}</button>
              <button className="btn btn-primary" disabled={!!busy}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
