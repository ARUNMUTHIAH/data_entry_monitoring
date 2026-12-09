// 2CQR Data Entry Monitor: desktop app (Electron).
//
// The same app as the website, on this PC:
//   - the server (server/index.js) runs in the background on http://localhost:47810 and serves the web app (client/dist)
//   - the RFID reader agent (reader-agent/agent.js) runs in the background too, so the reader connects by itself
//     (if the reader agent is already installed on this PC with Install-Reader, that copy is used instead)
//   - the window shows the app
// Both run with Electron's own Node.js (ELECTRON_RUN_AS_NODE), so Node.js does not need to be installed.
//
// Database connection: the gear on the login page (saved in the server's .env). A copy is kept in this app's data
// folder (%APPDATA%\2CQR Data Entry Monitor\server.env) so it survives an update of the app.
const { app, BrowserWindow, Menu, shell, dialog } = require('electron');
const { fork } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');

const PORT = Number(process.env.DESKTOP_PORT || 47810);
const APP_URL = `http://localhost:${PORT}`;
const ROOT = app.isPackaged ? process.resourcesPath : path.resolve(__dirname, '..');
const SERVER_DIR = path.join(ROOT, 'server');
const AGENT_DIR = path.join(ROOT, 'reader-agent');

if (!app.requestSingleInstanceLock()) { app.quit(); return; }

let win = null;
let server = null;
let agent = null;
let quitting = false;
const DATA = app.getPath('userData');
const LOGS = path.join(DATA, 'logs');
fs.mkdirSync(LOGS, { recursive: true });

/* ---------------- Logs (kept small) ---------------- */
function logStream(name) {
  const file = path.join(LOGS, name);
  try { if (fs.statSync(file).size > 2 * 1024 * 1024) fs.writeFileSync(file, ''); } catch { /* new */ }
  return fs.createWriteStream(file, { flags: 'a' });
}
const mainLog = logStream('desktop.log');
const say = (...a) => mainLog.write(`${new Date().toLocaleString()} ${a.join(' ')}\n`);

/* ---------------- The database settings survive an update ---------------- */
const envInApp = path.join(SERVER_DIR, '.env');
const envKept = path.join(DATA, 'server.env');
function restoreEnv() {
  try { if (!fs.existsSync(envInApp) && fs.existsSync(envKept)) { fs.copyFileSync(envKept, envInApp); say('Database settings restored from', envKept); } } catch (e) { say('Restore settings:', e.message); }
}
function keepEnv() {
  try { if (fs.existsSync(envInApp)) fs.copyFileSync(envInApp, envKept); } catch (e) { say('Keep settings:', e.message); }
}

/* ---------------- Background programs ---------------- */
function start(script, cwd, env, logName) {
  const out = logStream(logName);
  const child = fork(script, [], {
    cwd,
    env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  child.stdout.on('data', (d) => out.write(d));
  child.stderr.on('data', (d) => out.write(d));
  return child;
}

let serverOutput = '';
function startServer() {
  restoreEnv();
  serverOutput = '';
  server = start(path.join(SERVER_DIR, 'index.js'), SERVER_DIR, {
    PORT: String(PORT),
    NODE_ENV: 'production',
    BACKUP_DIR: process.env.BACKUP_DIR || path.join(DATA, 'backups'),
    // The database connection saved from the gear button: kept here so it stays after a restart or an update
    DB_SETTINGS_FILE: process.env.DB_SETTINGS_FILE || path.join(DATA, 'db-settings.json'),
  }, 'server.log');
  const keep = (d) => { serverOutput = (serverOutput + d).slice(-4000); };
  server.stdout.on('data', keep);
  server.stderr.on('data', keep);
  server.on('exit', (code) => {
    say(`Server stopped (code ${code}).`);
    server = null;
    keepEnv();
    if (quitting) return;
    // Changing the database from the login page may restart the server: start it again
    setTimeout(() => { if (!quitting) { startServer(); waitForServer().then((ok) => ok && win && win.webContents.reload()); } }, 1500);
  });
}

function startAgent() {
  agent = start(path.join(AGENT_DIR, 'agent.js'), AGENT_DIR, {}, 'reader-agent.log');
  agent.on('exit', (code) => {
    agent = null;
    if (quitting) return;
    // Code 0: the reader agent installed on this PC is already running and is used. Look again later, in case it stops.
    setTimeout(() => { if (!quitting) startAgent(); }, code === 0 ? 30000 : 5000);
  });
}

/** Waits until the server answers (any answer). false after 3 minutes or when the server stopped. */
function waitForServer(ms = 180000) {
  const until = Date.now() + ms;
  return new Promise((resolve) => {
    const tryOnce = () => {
      if (!server) return resolve(false);
      const req = http.get(`${APP_URL}/`, (res) => { res.resume(); resolve(true); });
      req.on('error', () => (Date.now() > until ? resolve(false) : setTimeout(tryOnce, 500)));
      req.setTimeout(3000, () => req.destroy());
    };
    tryOnce();
  });
}

/* ---------------- The window ---------------- */
function errorPage(text) {
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const html = `<!doctype html><meta charset="utf-8"><title>2CQR Data Entry Monitor</title>
<body style="font-family:Segoe UI,Arial,sans-serif;padding:32px;color:#1b1b1b;background:#f6f6f6">
<h2 style="margin:0 0 8px">The app could not start</h2>
<p style="color:#555">The server stopped while starting. What it said:</p>
<pre style="background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px;white-space:pre-wrap;font-size:12px;max-height:60vh;overflow:auto">${esc(text || '(nothing)')}</pre>
<p style="color:#555;font-size:13px">Logs: ${esc(LOGS)}. Close the app and open it again to retry.</p></body>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

async function createWindow() {
  win = new BrowserWindow({
    width: 1400, height: 900, minWidth: 1000, minHeight: 650,
    title: '2CQR Data Entry Monitor',
    icon: path.join(__dirname, 'build', 'icon.png'),
    show: false,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.once('ready-to-show', () => { win.maximize(); win.show(); });
  win.on('closed', () => { win = null; });
  // Links to other sites open in the normal browser; the app's own pages stay here
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(APP_URL)) return { action: 'allow' };
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(APP_URL)) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); }
  });
  // Downloads (reports, exports, backups): ask where to save, as a browser does
  win.webContents.session.on('will-download', (_e, item) => {
    item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), item.getFilename()) });
  });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r')) { win.webContents.reload(); e.preventDefault(); }
    if (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i')) { win.webContents.toggleDevTools(); e.preventDefault(); }
  });

  await win.loadFile(path.join(__dirname, 'loading.html'));
  const ok = await waitForServer();
  if (!win) return;
  if (ok) await win.loadURL(APP_URL);
  else await win.loadURL(errorPage(serverOutput));
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

// Windows groups the taskbar button and its icon by this ID (same as appId in package.json)
app.setAppUserModelId('in.2cqr.dataentrymonitor');

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  say(`Starting. App folder: ${ROOT}`);
  if (!fs.existsSync(path.join(SERVER_DIR, 'index.js'))) {
    dialog.showErrorBox('2CQR Data Entry Monitor', `The server files are missing (${SERVER_DIR}). Install the app again.`);
    app.quit();
    return;
  }
  startServer();
  startAgent();
  createWindow();
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  quitting = true;
  keepEnv();
  for (const c of [server, agent]) { try { c && c.kill(); } catch { /* already stopped */ } }
});
