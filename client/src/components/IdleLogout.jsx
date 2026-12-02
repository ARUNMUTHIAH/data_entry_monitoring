import { useEffect, useRef, useState } from 'react';
import { api, clearSession } from '../api.js';

/*
 * Auto logout when nobody uses the screen (Settings > Security & backups). Watches the keyboard, mouse and touch.
 * The last activity is shared by every tab of the app (localStorage), so working in one tab keeps the others logged in.
 * One minute before the end a notice gives the chance to stay logged in. The server also ends a login that sent
 * nothing for that long (browser closed, computer asleep).
 */
const LAST = '2cqr-last-activity';
const REASON = '2cqr-logout-reason';
const WARN_SECONDS = 60;
const EVENTS = ['keydown', 'mousedown', 'mousemove', 'wheel', 'touchstart', 'scroll'];

export const markActivity = () => { try { localStorage.setItem(LAST, String(Date.now())); } catch { /* storage blocked */ } };
const lastActivity = () => { try { return Number(localStorage.getItem(LAST)) || 0; } catch { return 0; } };

/** "1 hour", "30 minutes", "1 hour 30 minutes" */
export function idleLabel(min) {
  const h = Math.floor(min / 60); const m = min % 60;
  return [h ? `${h} hour${h > 1 ? 's' : ''}` : '', m ? `${m} minute${m > 1 ? 's' : ''}` : ''].filter(Boolean).join(' ');
}

/** Why the last logout happened (auto logout), for the login page; cleared with clearLogoutReason once shown. */
export function peekLogoutReason() {
  try { const r = localStorage.getItem(REASON); return r ? JSON.parse(r) : null; } catch { return null; }
}
export const clearLogoutReason = () => { try { localStorage.removeItem(REASON); } catch { /* ignore */ } };

export default function IdleLogout() {
  const [limit, setLimit] = useState(0); // minutes; 0 = never
  const [left, setLeft] = useState(null); // seconds left while the notice shows
  const done = useRef(false);

  // How long, from the admin's setting (checked again every 5 minutes, so a change reaches open screens)
  useEffect(() => {
    let stop = false;
    const load = () => api.get('/session-policy').then((r) => { if (!stop) setLimit(Number(r.idleLogoutMinutes) || 0); }).catch(() => {});
    load();
    const t = setInterval(load, 5 * 60 * 1000);
    return () => { stop = true; clearInterval(t); };
  }, []);

  // Activity: written at most every 2 seconds
  useEffect(() => {
    if (!lastActivity()) markActivity();
    let lastWrite = 0;
    const mark = () => { const now = Date.now(); if (now - lastWrite > 2000) { lastWrite = now; markActivity(); } };
    EVENTS.forEach((e) => window.addEventListener(e, mark, { passive: true, capture: true }));
    return () => EVENTS.forEach((e) => window.removeEventListener(e, mark, { capture: true }));
  }, []);

  useEffect(() => {
    if (!limit) { setLeft(null); return undefined; }
    const limitMs = limit * 60 * 1000;
    const check = async () => {
      if (done.current) return;
      const idle = Date.now() - (lastActivity() || Date.now());
      if (idle >= limitMs) {
        done.current = true;
        try { localStorage.setItem(REASON, JSON.stringify({ kind: 'idle', minutes: limit })); } catch { /* ignore */ }
        try { await api.post('/auth/idle-logout'); } catch { /* already ended on the server */ }
        clearSession();
        window.location.href = '/login';
        return;
      }
      const remain = Math.ceil((limitMs - idle) / 1000);
      setLeft(remain <= WARN_SECONDS ? remain : null);
    };
    check();
    const t = setInterval(check, 1000);
    return () => clearInterval(t);
  }, [limit]);

  if (left === null) return null;
  return (
    <div className="overlay" style={{ zIndex: 90 }}>
      <div className="modal idle-modal" role="alertdialog" aria-modal="true" aria-labelledby="idle-title">
        <div className="idle-count" aria-hidden="true">{left}</div>
        <h2 id="idle-title">Are you still there?</h2>
        <p className="small" style={{ marginTop: 6, lineHeight: 1.55 }}>
          This screen has not been used for {idleLabel(limit)}. For safety you will be logged out in <b>{left} second{left === 1 ? '' : 's'}</b>.
          Anything not saved yet will be lost.
        </p>
        <div className="row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
          <button type="button" className="btn btn-primary" autoFocus onClick={() => { markActivity(); setLeft(null); }}>Stay logged in</button>
        </div>
      </div>
    </div>
  );
}
