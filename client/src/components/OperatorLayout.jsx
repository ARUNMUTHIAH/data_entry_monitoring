import { useEffect, useRef, useState } from 'react';
import { AGENT_SETUP_URL, readerLabel, readerStatus, useReaderStatus } from '../readerAgent.js';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { api, clearSession, currentUser, logout, useApi, userId } from '../api.js';
import { Logo, ToastProvider, useToast } from './ui.jsx';
import { IconCoffee, IconPower } from './Icons.jsx';
import EndShiftModal from '../pages/operator/EndShiftModal.jsx';
import IdleLogout from './IdleLogout.jsx';

export default function OperatorLayout() {
  return <ToastProvider><OperatorShell /></ToastProvider>;
}

const minsSince = (t) => (t ? Math.max(0, Math.floor((Date.now() - new Date(t).getTime()) / 60000)) : 0);
const clockOf = (t) => new Date(t).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' }).toLowerCase();

function OperatorShell() {
  const { data, reload } = useApi(`/operator/${userId()}/myday`);
  const toast = useToast();
  const [onBreak, setOnBreak] = useState(false);
  const [breakSince, setBreakSince] = useState(null);
  const [busy, setBusy] = useState(false);
  const [, tick] = useState(0);
  // Only operators the admin gave a reader to (Settings > RFID reader) see the reader badge or report reader status
  const { data: formCfg } = useApi('/form-config');
  const hasReader = !!formCfg?.tagWriting;
  const hasReaderRef = useRef(false);
  hasReaderRef.current = hasReader;
  useEffect(() => { if (data) { setOnBreak(!!data.onBreak); setBreakSince(data.breakSince || null); } }, [data]);
  // Keep the header up to date: figures every minute, the break timer every 20 seconds
  useEffect(() => {
    const a = setInterval(() => reload(), 60 * 1000);
    const b = setInterval(() => tick((x) => x + 1), 20 * 1000);
    return () => { clearInterval(a); clearInterval(b); };
  }, [reload]);
  const [ending, setEnding] = useState(false);
  const navigate = useNavigate();
  const goToLogin = async (msg) => { toast.warning(msg, { title: 'Shift ended' }); await logout(); navigate('/login', { replace: true }); };
  const me = currentUser();
  const onSentBack = useLocation().pathname.endsWith('/sent-back');

  // Heartbeat: tells the server how long ago the keyboard or mouse was last used (the last sign of work, used
  // to close a day that was never logged out). It does not make a break: breaks are only "Take a break".
  const lastState = useRef(null); // last state from the heartbeat: entering | break | out
  useEffect(() => {
    const id = userId();
    let last = Date.now();
    let sending = false;
    let lastSent = 0;
    const send = async () => {
      if (sending || !id) return;
      sending = true; lastSent = Date.now();
      try {
        const rs = readerStatus();
        const r = await api.post(`/operator/${id}/activity`, {
          idleSeconds: Math.round((Date.now() - last) / 1000),
          ...(hasReaderRef.current ? { reader: { agent: rs.agent === 'running', online: rs.agent === 'running' && rs.online, name: rs.reader } } : {}),
        });
        if (r.state === 'out') { goToLoginRef.current?.('Your shift was ended. Log in again to carry on.'); return; }
        // Break started or ended on another screen: refresh the header now
        if (lastState.current && r.state !== lastState.current) reload();
        lastState.current = r.state;
      } catch { /* network down: the server counts the quiet time itself */ } finally { sending = false; }
    };
    const mark = () => {
      const quietFor = Date.now() - last;
      last = Date.now();
      // Back from a quiet spell: report at once
      if (quietFor > 60 * 1000 && Date.now() - lastSent > 5000) send();
    };
    const EVENTS = ['keydown', 'mousedown', 'mousemove', 'wheel', 'touchstart', 'scroll'];
    EVENTS.forEach((e) => window.addEventListener(e, mark, { passive: true, capture: true }));
    const onVisible = () => { if (document.visibilityState === 'visible') send(); };
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(send, 30 * 1000);
    send();
    return () => {
      EVENTS.forEach((e) => window.removeEventListener(e, mark, { capture: true }));
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, [reload]);

  const goToLoginRef = useRef(null);
  goToLoginRef.current = goToLogin;

  /** Start (want = true) or end (want = false) a break. Says which, so a double click cannot undo it. */
  const setBreak = async (want) => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await api.post(`/operator/${userId()}/break`, { onBreak: want });
      setOnBreak(r.onBreak);
      setBreakSince(r.onBreak ? r.since : null);
      // Starting a break needs no message: the break bar says it. Ending one gets a short confirmation.
      if (!r.onBreak) toast.success('Welcome back. Your working time is running again.', { title: 'Break ended' });
      reload();
    } catch (e) {
      if (e.data?.code === 'SHIFT_ENDED' || e.data?.code === 'NO_SHIFT') { goToLogin(e.message); return; }
      toast.error(e.message, { title: want ? 'Break not started' : 'Break not ended' });
    } finally { setBusy(false); }
  };
  const breakMin = minsSince(breakSince);
  // Set by the shift time (not a break the operator can start or end)
  const startsAt = !onBreak ? data?.shiftStartsAt : null;
  // On a break the screen is locked: nothing behind the lock screen can be clicked or typed into
  const locked = onBreak;
  const pageRef = useRef(null);
  useEffect(() => {
    const el = pageRef.current;
    if (!el) return;
    if (locked) { el.setAttribute('inert', ''); document.activeElement?.blur?.(); } else el.removeAttribute('inert');
  }, [locked]);
  // RFID reader on this PC: shown in the header, and sent to the admin's Live floor with the next heartbeat
  const reader = useReaderStatus();
  const rl = readerLabel(reader);
  const readerKey = `${reader.agent}|${reader.online}`;
  const firstReader = useRef(readerKey);
  useEffect(() => {
    if (firstReader.current === readerKey || reader.agent === 'connecting') return;
    firstReader.current = readerKey;
    const id = userId();
    if (id && hasReader) api.post(`/operator/${id}/activity`, { idleSeconds: 0, reader: { agent: reader.agent === 'running', online: reader.agent === 'running' && reader.online, name: reader.reader } }).catch(() => {});
  }, [readerKey]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <ToastProvider>
      <IdleLogout />
      <div className="op-shell">
        <div ref={pageRef} className="op-page" aria-hidden={locked || undefined}>
        <header className="op-header">
          <NavLink to="/" className="row" style={{ gap: 10 }}>
            <Logo size={26} />
            <div><div className="brand-name">2CQR Book Entry</div><div className="brand-sub">{data?.projectName || ''}</div></div>
          </NavLink>
          <nav className="op-nav">
            <NavLink to="new-record">New record</NavLink>
            <NavLink to="my-records">My records</NavLink>
            <NavLink to="my-attendance">My attendance</NavLink>
            {/* Sent back by the reviewer: always here, with the number still to fix */}
            <NavLink to="sent-back" title="Records the reviewer sent back for correction">Sent back{data?.sentBack > 0 && <span className="nav-count">{data.sentBack}</span>}</NavLink>
          </nav>
          <div className="tools">
            {hasReader && (reader.agent === 'missing'
              ? <a className={`pill pill-${rl.tone} reader-pill`} href={AGENT_SETUP_URL} download title={`${rl.title} Click to download the reader setup.`}><i className={`dot ${rl.tone}`} /> {rl.label} · Set up</a>
              : <span className={`pill pill-${rl.tone} reader-pill`} title={rl.title}><i className={`dot ${rl.tone}`} /> {rl.label}</span>)}
            <div className="shift-info">{data?.loginTime ? `On shift since ${data.loginTime}` : 'Starting your shift…'}<br /><b>{onBreak ? `On break · ${breakMin} min` : startsAt ? `Shift starts ${startsAt}` : data ? `${data.timeEntering} working` : ''}</b></div>
            <button className={`btn ${onBreak ? 'btn-primary' : ''}`} onClick={() => setBreak(!onBreak)} disabled={busy || !data || (!onBreak && !!startsAt)}
              title={onBreak ? 'End break and carry on working' : startsAt ? `Working time starts at ${startsAt}` : 'Take a break (working time pauses)'}>
              <IconCoffee /> <span className="btn-label">{busy ? 'Please wait…' : onBreak ? 'End break' : 'Take a break'}</span>
            </button>
            <button className="btn" onClick={() => { reload(); setEnding(true); }} disabled={!data} title="End shift and log out"><IconPower /> <span className="btn-label">End shift</span></button>
            <span className="avatar red">{me?.initials}</span>
            <b className="op-name" style={{ fontSize: 12.5 }}>{me?.name}</b>
          </div>
        </header>
        {/* The notice shows when a reviewer sent something back (the Sent back tab is always there too) */}
        {data?.sentBack > 0 && !onSentBack && (
          <div className="sent-back-bar" role="status">
            <b>{data.sentBack} record{data.sentBack > 1 ? 's were' : ' was'} sent back by the reviewer.</b> Fix {data.sentBack > 1 ? 'them' : 'it'} first: {data.sentBack > 1 ? 'they do' : 'it does'} not count for payment until accepted.
            <NavLink to="sent-back" className="btn btn-sm" style={{ marginLeft: 10 }}>Fix now</NavLink>
          </div>
        )}
        <Outlet context={{ day: data, reloadDay: reload }} />
        </div>
        {locked && !ending && (
          <div className="break-lock" role="dialog" aria-modal="true" aria-labelledby="break-lock-title">
            <div className="break-lock-card">
              <IconCoffee />
              <h2 id="break-lock-title">You are on a break</h2>
              <p>Since {breakSince ? clockOf(breakSince) : '…'} · <b>{breakMin} min</b></p>
              <p className="muted">Your working time is paused and the screen is locked. Press <b>End break</b> to carry on working.</p>
              <button className="btn btn-primary" onClick={() => setBreak(false)} disabled={busy} autoFocus>{busy ? 'Please wait…' : 'End break'}</button>
              <button className="btn btn-sm" onClick={() => { reload(); setEnding(true); }} disabled={!data}><IconPower /> End shift</button>
            </div>
          </div>
        )}
        {ending && (
          <EndShiftModal
            data={data?.shiftEnd}
            onClose={() => setEnding(false)}
            // The end-shift call already ended the shift and the login: go to the login page at once
            onEnded={() => { clearSession(); navigate('/login', { replace: true }); }}
          />
        )}
      </div>
    </ToastProvider>
  );
}
