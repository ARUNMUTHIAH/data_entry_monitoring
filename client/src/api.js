import { useCallback, useEffect, useRef, useState } from 'react';
import { secureCall, answerBlob } from './secure.js';

/* ---------------- Session (who is logged in, and their role) ---------------- */
const KEY = '2cqr-session';

export function getSession() {
  try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch { return null; }
}
export function saveSession(session) {
  try { localStorage.setItem(KEY, JSON.stringify(session)); } catch { /* storage blocked */ }
}
export function clearSession() {
  try { localStorage.removeItem(KEY); } catch { /* storage blocked */ }
}
export const currentUser = () => getSession()?.user || null;

// The login is shared by every tab of this browser. When another tab logs in as someone else or logs out,
// this tab reloads so it shows that user's side, instead of sending the other user's requests from this page.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY && e.key !== null) return;
    let before = null;
    try { before = JSON.parse(e.oldValue || 'null')?.user?.id ?? null; } catch { /* unreadable */ }
    if ((currentUser()?.id ?? null) !== before) window.location.replace(currentUser() ? homeFor(currentUser().role) : '/login');
  });
}
/** The logged-in user's ID, e.g. OP-04 or AD-01. */
export const userId = () => currentUser()?.id || '';
/** Where each role lands after login. */
export const homeFor = (role) => (role === 'admin' ? '/admin/overview' : '/operator/new-record');

/* ---------------- System log: errors in the browser ----------------
   Page crashes, scripts that failed and calls that could not reach the server are sent to the server's system log
   (Settings > Security & backups > System log). When the server cannot be reached they wait in this browser
   (at most 20) and are sent with the next call that works. The same message is sent at most once a minute. */
const LOG_KEY = '2cqr-pending-log';
const recent = new Map();
let sendingLog = false;
function pendingLog() { try { return JSON.parse(localStorage.getItem(LOG_KEY)) || []; } catch { return []; } }
function keepPending(list) { try { localStorage.setItem(LOG_KEY, JSON.stringify(list.slice(-20))); } catch { /* storage blocked */ } }
async function sendPendingLog() {
  if (sendingLog) return;
  const list = pendingLog();
  if (!list.length) return;
  sendingLog = true;
  try {
    while (list.length) {
      await secureCall('POST', '/client-log', list[0], getSession()?.token);
      list.shift();
      keepPending(list);
    }
  } catch { /* still offline: try again later */ } finally { sendingLog = false; }
}
/** Sends an error from the browser to the system log. entry: { kind, message, stack, source, api, status, level }. */
export function reportClientError(entry) {
  try {
    const message = String(entry.message || 'error').slice(0, 800);
    const sig = `${entry.kind}|${message}`;
    if (Date.now() - (recent.get(sig) || 0) < 60000) return;
    recent.set(sig, Date.now());
    keepPending([...pendingLog(), {
      level: entry.level || 'error', kind: String(entry.kind || 'error').slice(0, 40), message,
      stack: entry.stack ? String(entry.stack).slice(0, 4000) : undefined, source: entry.source ? String(entry.source).slice(0, 300) : undefined,
      api: entry.api ? String(entry.api).slice(0, 300) : undefined, status: Number.isInteger(entry.status) ? entry.status : undefined,
      page: `${window.location.pathname}`.slice(0, 300), at: new Date().toISOString(),
    }]);
    sendPendingLog();
  } catch { /* logging must never break the page */ }
}
if (typeof window !== 'undefined') {
  window.addEventListener('error', (e) => {
    // A picture or script that did not load has no message; skip those
    if (!e.message) return;
    reportClientError({ kind: 'script', message: e.message, stack: e.error?.stack, source: `${e.filename || ''}:${e.lineno || ''}:${e.colno || ''}` });
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    if (r?.network || r?.status) return; // failed server calls are logged where they happen
    reportClientError({ kind: 'promise', message: r?.message || String(r), stack: r?.stack });
  });
  // Something waiting from an earlier offline spell: send it once the page has loaded
  setTimeout(sendPendingLog, 5000);
}

/* ---------------- API ---------------- */
// Every call is encrypted (secure.js): the address, the login token, what is sent and the answer.
async function call(method, url, body) {
  try {
    const r = await secureCall(method, url, body, getSession()?.token);
    if (pendingLog().length) sendPendingLog(); // the server is back: send what waited
    return r;
  } catch (e) {
    if (!e.status && !url.startsWith('/client-log')) reportClientError({ kind: 'network', message: `Server not reachable: ${method} ${url.split('?')[0]}`, api: url.split('?')[0], level: 'warn' });
    if (e.network) throw e;
    if (e.status) throw Object.assign(new Error(friendlyError(e.status, e.data?.error, url)), { data: e.data || {}, status: e.status });
    throw Object.assign(new Error("Can't reach the server. Check the network connection, then try again."), { data: {}, network: true });
  }
}
function check(r, url) {
  // Session expired or server restarted: back to login
  if (r.s === 401 && !url.startsWith('/auth/login') && !url.startsWith('/db-settings')) {
    clearSession();
    if (window.location.pathname !== '/login') window.location.href = '/login';
  }
  if (r.s < 200 || r.s >= 300) {
    const data = r.j && typeof r.j === 'object' ? r.j : {};
    const err = new Error(friendlyError(r.s, data.error, url));
    err.data = data;
    err.status = r.s;
    throw err;
  }
}
async function request(method, url, body) {
  const r = await call(method, url, body);
  check(r, url);
  return r.j ?? {};
}

/** A message a person can act on. Server messages written for users are kept; technical ones are replaced. */
function friendlyError(status, msg, url) {
  if (status === 401) return url.startsWith('/auth/login') || url.startsWith('/db-settings') ? (msg || 'Wrong username or password.') : 'Your login has expired. Please log in again.';
  if (status === 403) return 'You do not have access to this. Ask the admin if you need it.';
  if (status >= 500 || !msg || /^(Server error|Database error)|ER_[A-Z_]+|ECONN|ETIMEDOUT|Request failed/.test(msg)) {
    if (status === 404) return 'That item was not found. It may have been removed. Refresh the page.';
    return 'Something went wrong on the server, so this may not have been saved. Try again in a moment. If it keeps happening, tell the admin.';
  }
  return msg;
}

export const api = {
  get: (url) => request('GET', url),
  post: (url, body = {}) => request('POST', url, body),
  put: (url, body = {}) => request('PUT', url, body),
};

/* ---------------- Files ---------------- */
const apiPath = (url) => url.replace(/^\/api(?=\/)/, '');

/** An image or document kept on the server, fetched through the encrypted channel, as a blob: address. */
export async function fileBlobUrl(url) {
  const path = apiPath(url);
  const r = await call('GET', path);
  check(r, path);
  if (!r.b64 && r.b64 !== '') throw new Error('This file could not be opened.');
  return URL.createObjectURL(answerBlob(r));
}

/** A one-time download address (60 seconds) for a file the browser saves itself: CSV, Excel, PDF, ZIP, backups. */
export async function downloadUrl(url) {
  const r = await api.post('/files/ticket', { url: `/api${apiPath(url)}` });
  return r.url;
}
/** Starts a download (from a click). */
export async function download(url) {
  const href = await downloadUrl(url);
  const a = document.createElement('a');
  a.href = href;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
/**
 * Asks where to save a file: the browser's "Save as" window, where the user picks the folder and name.
 * Must be called straight from a click. Returns a file handle, null when the user cancelled, or undefined when
 * the browser has no such window (Firefox, Safari): then use download(), which saves to the browser's download place.
 */
export async function pickSaveFile(suggestedName, { description = 'Backup file', ext = '.gz', mime = 'application/gzip' } = {}) {
  if (typeof window.showSaveFilePicker !== 'function') return undefined;
  try {
    return await window.showSaveFilePicker({ suggestedName, types: [{ description, accept: { [mime]: [ext] } }] });
  } catch (e) {
    if (e?.name === 'AbortError') return null; // cancelled
    throw e;
  }
}
/** Writes a server file into a file picked with pickSaveFile. */
export async function saveToFile(handle, url) {
  const href = await downloadUrl(url);
  const res = await fetch(href);
  if (!res.ok || !res.body) throw new Error('The file could not be downloaded. Try again.');
  await res.body.pipeTo(await handle.createWritable());
}
/** Opens a file in a new tab (from a click). The tab is opened at once, so the browser does not block it. */
export async function openInNewTab(url) {
  const w = window.open('', '_blank');
  try {
    const href = await downloadUrl(url);
    if (w) { w.opener = null; w.location.href = href; } else window.location.href = href;
  } catch (e) {
    if (w) w.close();
    throw e;
  }
}


export async function logout() {
  try { await api.post('/auth/logout'); } catch { /* already logged out */ }
  clearSession();
}

/** Fetch JSON from the API. Returns { data, error, loading, reload, setData }. */
export function useApi(url) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const latest = useRef(0); // only the newest request may set the data (an older, slower answer is dropped)

  const reload = useCallback(() => {
    const n = ++latest.current;
    if (!url) { setLoading(false); return Promise.resolve(); } // null: nothing to load
    setLoading(true);
    return api.get(url)
      .then((d) => { if (n === latest.current) { setData(d); setError(null); } })
      .catch((e) => { if (n === latest.current) setError(e.message); })
      .finally(() => { if (n === latest.current) setLoading(false); });
  }, [url]);

  useEffect(() => { reload(); }, [reload]);
  return { data, error, loading, reload, setData };
}

export const fmt = (n) => Number(n).toLocaleString('en-IN');
export const fmtUS = (n) => Number(n).toLocaleString('en-US');
