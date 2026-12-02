import { createContext, forwardRef, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { IconEye, IconEyeOff } from './Icons.jsx';
import { fileBlobUrl, download, openInNewTab } from '../api.js';

/* ---------------- Images kept on the server ---------------- */
// Images come through the encrypted channel and are shown from a blob: address. Book images never change
// (a new photo gets a new id), so the last 300 are kept for the page's life.
const IMG_CACHE_MAX = 300;
const imgCache = new Map(); // path -> Promise<blob url>
function cachedBlobUrl(path) {
  const immutable = /^\/api\/images\/\d+$/.test(path);
  if (!immutable) return { p: fileBlobUrl(path), owned: true };
  let p = imgCache.get(path);
  if (!p) {
    p = fileBlobUrl(path);
    p.catch(() => imgCache.delete(path));
    imgCache.set(path, p);
    if (imgCache.size > IMG_CACHE_MAX) {
      const [old, op] = imgCache.entries().next().value;
      imgCache.delete(old);
      op.then((u) => URL.revokeObjectURL(u), () => {});
    }
  }
  return { p, owned: false };
}

/**
 * <img> for a server file (src '/api/...'), loaded when it scrolls into view. Any other src (data:, blob:, https:)
 * is shown as it is.
 */
export function SecureImg({ src, onError, loading, ...rest }) {
  const isApi = typeof src === 'string' && src.startsWith('/api/');
  const [url, setUrl] = useState(isApi ? null : src);
  const [visible, setVisible] = useState(loading !== 'lazy');
  const holder = useRef(null);
  useEffect(() => {
    if (visible || !isApi) return undefined;
    const el = holder.current;
    if (!el || typeof IntersectionObserver === 'undefined') { setVisible(true); return undefined; }
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { setVisible(true); io.disconnect(); } }, { rootMargin: '200px' });
    io.observe(el);
    return () => io.disconnect();
  }, [visible, isApi]);
  useEffect(() => {
    if (!isApi) { setUrl(src); return undefined; }
    setUrl(null);
    if (!visible) return undefined;
    let alive = true;
    const { p, owned } = cachedBlobUrl(src);
    let made = null;
    p.then((u) => { made = u; if (alive) setUrl(u); else if (owned) URL.revokeObjectURL(u); })
      .catch(() => { if (alive && onError) onError(); });
    return () => { alive = false; if (owned && made) URL.revokeObjectURL(made); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, isApi, visible]);
  if (!url) return <span ref={holder} className={rest.className} style={rest.style} aria-busy="true" />;
  return <img src={url} onError={onError} {...rest} />;
}

export const Logo = ({ size = 26 }) => <img src="/logo.svg" width={size} height={size} alt="" style={{ flex: 'none' }} />;

export const Pill = ({ tone = 'gray', children, className = '' }) => <span className={`pill pill-${tone} ${className}`}>{children}</span>;

export const Card = ({ title, right, children, className = '', style }) => (
  <div className={`card ${className}`} style={style}>
    {(title || right) && (
      <div className="card-head">
        {typeof title === 'string' ? <div className="card-title">{title}</div> : title}
        {right && <div className="small muted">{right}</div>}
      </div>
    )}
    {children}
  </div>
);

export const Stat = ({ label, value, sub, tone, children }) => (
  <div className="card stat-card">
    <div className="stat-label">{label}</div>
    <div className={`stat-value num ${tone || ''}`}>{value}</div>
    {children}
    {sub && <div className="stat-sub">{sub}</div>}
  </div>
);

export const Bar = ({ pct, variant = '', thick }) => (
  <div className={`hbar ${variant} ${thick ? 'thick' : ''}`}><span style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} /></div>
);

export const BarRow = ({ label, value, pct, variant }) => (
  <div className="bar-row">
    <div className="between"><span>{label}</span><b className="num">{value}</b></div>
    <Bar pct={pct} variant={variant} thick />
  </div>
);

export const Seg = ({ options, value, onChange }) => (
  <div className="seg">
    {options.map((o) => (
      <button key={o} className={o === value ? 'on' : ''} onClick={() => onChange?.(o)}>{o}</button>
    ))}
  </div>
);

export const Toggle = ({ on, onChange, disabled, title }) => (
  <button type="button" className={`toggle ${on ? 'on' : ''}`} onClick={() => !disabled && onChange?.(!on)} aria-pressed={on} disabled={disabled} title={title} />
);

/** onKeyDown for admin forms: Enter in a box does not submit (save) the form. Only the Save button saves. */
export const noEnterSave = (e) => {
  if (e.key === 'Enter' && e.target.tagName === 'INPUT' && !['submit', 'button', 'checkbox', 'radio'].includes(e.target.type)) e.preventDefault();
};

export const Loading =({ error }) => (
  <div className="page">
    {error ? (
      <div className="card load-error" role="alert">
        <b>This page could not be loaded.</b>
        <div className="small" style={{ marginTop: 4 }}>{error}</div>
        <button className="btn btn-sm" style={{ marginTop: 10 }} onClick={() => window.location.reload()}>Try again</button>
      </div>
    ) : <div className="card muted">Loading…</div>}
  </div>
);

/* Toast: short messages after an action.
   toast.success('Record saved.')        green, for things that worked
   toast.error('Could not save.')        red, stays longer, for things that failed
   toast.warning('Fill the ... fields')  amber, the user must fix something first
   toast.info('Scan the barcode now.')   blue, a hint
   Each takes an optional { title } to replace the default heading. toast('text') is the same as toast.info. */
const TOAST_KIND = {
  success: { title: 'Done', icon: '✓', ms: 3500 },
  error: { title: "Couldn't do that", icon: '!', ms: 8000 },
  warning: { title: 'Check this first', icon: '!', ms: 6000 },
  info: { title: '', icon: 'i', ms: 4500 },
};
const ToastCtx = createContext(null);

/**
 * A link that downloads a server file (url '/api/...') with a one-time download address, so the login token is never in
 * a link. newTab opens it in a new tab instead (a PDF or photo to look at).
 */
export function DownloadLink({ url, newTab = false, disabled = false, className = '', children, ...rest }) {
  const toast = useContext(ToastCtx);
  const [busy, setBusy] = useState(false);
  const off = disabled || !url;
  const go = async (e) => {
    e.preventDefault();
    if (off || busy) return;
    setBusy(true);
    try { await (newTab ? openInNewTab(url) : download(url)); } catch (x) {
      const msg = x.message || 'The file could not be downloaded.';
      if (toast) toast.error(msg); else window.alert(msg);
    } finally { setBusy(false); }
  };
  return (
    <a href={off ? undefined : '#'} role="button" className={`${className}${off ? ' disabled' : ''}`} aria-disabled={off} aria-busy={busy} onClick={go} {...rest}>
      {children}
    </a>
  );
}
let toastSeq = 0;
export function ToastProvider({ children }) {
  const [items, setItems] = useState([]);
  const remove = useCallback((id) => setItems((list) => list.filter((t) => t.id !== id)), []);
  const show = useCallback((kind, message, opts = {}) => {
    if (!message) return;
    const k = TOAST_KIND[kind] ? kind : 'info';
    const id = ++toastSeq;
    // The same message twice in a row is shown once
    setItems((list) => [...list.filter((t) => t.message !== String(message)).slice(-2), { id, kind: k, title: opts.title ?? TOAST_KIND[k].title, message: String(message) }]);
    setTimeout(() => remove(id), opts.ms || TOAST_KIND[k].ms);
  }, [remove]);
  const api = useMemo(() => {
    const t = (m, o) => show('info', m, o);
    t.success = (m, o) => show('success', m, o);
    t.error = (m, o) => show('error', m, o);
    t.warning = (m, o) => show('warning', m, o);
    t.info = (m, o) => show('info', m, o);
    return t;
  }, [show]);
  return (
    <ToastCtx.Provider value={api}>
      {children}
      <div className="toasts">
        {items.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`} role={t.kind === 'error' || t.kind === 'warning' ? 'alert' : 'status'}>
            <span className="toast-icon" aria-hidden="true">{TOAST_KIND[t.kind].icon}</span>
            <div className="toast-body">
              {t.title && <div className="toast-title">{t.title}</div>}
              <div className="toast-msg">{t.message}</div>
            </div>
            <button className="toast-close" onClick={() => remove(t.id)} aria-label="Close">×</button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}
const noop = Object.assign(() => {}, { success() {}, error() {}, warning() {}, info() {} });
export const useToast = () => useContext(ToastCtx) || noop;

/**
 * Password box with an eye button that shows or hides what was typed.
 * Takes the same props as <input>; forwardRef so callers can focus it.
 */
export const PasswordInput = forwardRef(function PasswordInput({ className = '', style, ...props }, ref) {
  const [shown, setShown] = useState(false);
  return (
    <div className="pwd-wrap" style={style}>
      <input {...props} ref={ref} className={className} type={shown ? 'text' : 'password'} />
      <button
        type="button"
        className="pwd-eye"
        onClick={() => setShown((v) => !v)}
        onMouseDown={(e) => e.preventDefault()} // keep the cursor in the box
        aria-label={shown ? 'Hide password' : 'Show password'}
        aria-pressed={shown}
        title={shown ? 'Hide password' : 'Show password'}
      >
        {shown ? <IconEyeOff size={16} /> : <IconEye size={16} />}
      </button>
    </div>
  );
});
