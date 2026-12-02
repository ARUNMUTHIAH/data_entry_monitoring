import { createContext, useContext, useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { api, currentUser, logout, useApi } from '../api.js';
import { Logo, ToastProvider } from './ui.jsx';
import IdleLogout from './IdleLogout.jsx';
import {
  IconHome, IconLive, IconHourly, IconUsers, IconClock, IconFlag, IconDownload, IconRupee, IconGear, IconBell, IconReport,
} from './Icons.jsx';

const NAV = [
  { sec: 'Monitor' },
  { to: 'overview', label: 'Overview', icon: IconHome },
  { to: 'live-floor', label: 'Live floor', icon: IconLive },
  { to: 'hourly-output', label: 'Hourly output', icon: IconHourly },
  { to: 'operators', label: 'Operators', icon: IconUsers },
  { to: 'attendance', label: 'Attendance', icon: IconClock },
  { sec: 'Quality' },
  { to: 'review-queue', label: 'Review queue', icon: IconFlag, badge: true },
  { sec: 'Delivery' },
  { to: 'export', label: 'Export data', icon: IconDownload },
  { to: 'payment', label: 'Contractor payment', icon: IconRupee },
  { to: 'reports', label: 'Reports', icon: IconReport },
  { to: 'settings', label: 'Settings', icon: IconGear },
];

// Lets the top bar of each page open the side menu on small screens
const MenuCtx = createContext(() => {});

export default function AdminLayout() {
  const { data: p, reload } = useApi('/project');
  const me = currentUser();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => { setMenuOpen(false); }, [pathname]);
  const doLogout = async () => { await logout(); navigate('/login', { replace: true }); };
  return (
    <ToastProvider>
      <IdleLogout />
      <div className="admin">
        {menuOpen && <div className="side-backdrop" onClick={() => setMenuOpen(false)} />}
        <aside className={`sidebar ${menuOpen ? 'open' : ''}`}>
          <NavLink to="/" className="brand">
            <Logo size={24} />
            <div><div className="brand-name">2CQR</div><div className="brand-sub">Data Entry Monitor</div></div>
          </NavLink>
          <div className="project-box">
            <div className="lbl">PROJECT</div>
            <div className="name">{p?.name || '…'}</div>
            <div className="sub">
              {p ? <>Day {p.day}{p.totalDays ? ` of ${p.totalDays}` : ''}</> : null}
            </div>
          </div>
          <nav>
            {NAV.map((n) => n.sec
              ? <div key={n.sec} className="nav-sec">{n.sec}</div>
              : (
                <NavLink key={n.to} to={n.to} className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
                  <n.icon /> {n.label}
                  {n.badge && p?.waitingReview > 0 && <span className="count-badge">{p.waitingReview}</span>}
                </NavLink>
              ))}
          </nav>
          <div className="side-foot">
            <span className="avatar">{me?.initials}</span>
            <div className="grow"><div className="name">{me?.name}</div><div className="role">{me?.title}</div></div>
            <button className="btn btn-sm" onClick={doLogout} title="Log out">Log out</button>
          </div>
        </aside>
        <main className="admin-main">
          <MenuCtx.Provider value={() => setMenuOpen(true)}>
            <Outlet context={{ project: p, reloadProject: reload }} />
          </MenuCtx.Provider>
        </main>
      </div>
    </ToastProvider>
  );
}

// The library's local time, refreshed every 30 seconds
const TZ = 'Asia/Kolkata';
const clock = () => {
  const d = new Date();
  return `${d.toLocaleDateString('en-IN', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })} · ${d.toLocaleTimeString('en-IN', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).toLowerCase()}`;
};

export function Topbar({ title, children }) {
  const openMenu = useContext(MenuCtx);
  const [now, setNow] = useState(clock);
  const [alerts, setAlerts] = useState(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const t = setInterval(() => setNow(clock()), 30000);
    api.get('/admin/alerts').then(setAlerts).catch(() => {});
    return () => clearInterval(t);
  }, []);
  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (next && alerts?.unread) { try { setAlerts(await api.post('/admin/alerts/read')); } catch { /* keep the list */ } }
  };
  return (
    <header className="topbar">
      <button className="menu-btn" onClick={openMenu} aria-label="Open menu">☰</button>
      <h1>{title}</h1>
      {children}
      <div className="right-tools">
        <div style={{ position: 'relative' }}>
          <button className="icon-btn" title="Notifications" onClick={toggle}>
            <IconBell />{alerts?.unread > 0 && <span className="bell-dot">{alerts.unread}</span>}
          </button>
          {open && (
            <div className="bell-menu">
              <div className="bold small" style={{ marginBottom: 6 }}>Notifications</div>
              {!alerts?.items?.length && <div className="tiny muted">Nothing yet.</div>}
              {alerts?.items?.map((a) => (
                <div key={a.id} className={`bell-item ${a.read ? '' : 'unread'}`}><div className="small">{a.message}</div><div className="tiny muted">{a.when}</div></div>
              ))}
            </div>
          )}
        </div>
        <span className="topbar-clock">{now}</span>
      </div>
    </header>
  );
}
