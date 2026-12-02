import { useEffect, useRef, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { api, currentUser, fmtUS, homeFor, saveSession, useApi } from '../../api.js';
import { Logo, PasswordInput } from '../../components/ui.jsx';
import { IconCheck } from '../../components/Icons.jsx';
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
              <Fact k="Shift" v={i.shift || '…'} s={i.lunch} />
              <Fact k="Project" v={info ? `Day ${i.day}${i.totalDays ? ` of ${i.totalDays}` : ''}` : '…'} s={i.projectName || ''} />
              <Fact k="Books entered" v={info ? fmtUS(i.entered) : '…'} s={i.totalBooks ? `of ${fmtUS(i.totalBooks)} · ${pct}%` : ''} />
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

/** Passwords are set only by the admin (no email reset), so this explains whom to ask. */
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
      <div className="modal forgot-modal" role="dialog" aria-modal="true" aria-labelledby="forgot-title">
        <div className="forgot-icon" aria-hidden="true">?</div>
        <h2 id="forgot-title">Forgot your password?</h2>
        <p className="small" style={{ marginTop: 8, lineHeight: 1.55 }}>
          For your safety, passwords cannot be reset from this screen. <b>Please ask your admin</b> to set a new password for you.
        </p>
        <ol className="forgot-steps">
          <li>Tell the admin or your supervisor your <b>username</b>. Never tell anyone your old password.</li>
          <li>The admin sets a new password in <b>Operators → Edit</b>.</li>
          <li>Log in with the new password the admin gives you privately.</li>
        </ol>
        <div className="forgot-note tiny">
          Locked out after many wrong passwords? Wait 15 minutes and try again, or ask the admin.
          If you are the admin, ask the person who manages the server.
        </div>
        <div className="row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
          <button ref={okRef} type="button" className="btn btn-primary" onClick={onClose}>OK, I will ask the admin</button>
        </div>
      </div>
    </div>
  );
}
