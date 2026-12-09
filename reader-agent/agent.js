// 2CQR RFID reader agent. Runs on each operator PC next to the browser.
//
// Card readers such as the HID OMNIKEY 5022 do not type like a keyboard: programs must ask them for the tag.
// A browser cannot do that, so this small service does: it watches the readers through Windows' own
// smart card service (pcsc.ps1 / Pcsc.cs, no vendor SDK) and tells the 2CQR page on this PC about them.
//
//   GET http://127.0.0.1:47800/status   { online, readers, card, lastTag }
//   GET http://127.0.0.1:47800/events   Server-Sent Events: "status" when something changes, "tag" for each tag read
//   POST http://127.0.0.1:47800/write   { uid, text }: writes the text (e.g. the accession number) to the tag with this
//                                       UID lying on the reader, and reads it back -> { ok, uid, type, model } or { ok: false, error }
//
// Data model: ISO 15693 book tags are written in the 2CQR "2APL" model (as the 2CQR Tagging app and card reader SDK do),
// using the SDK's own encoder (sdk/itemId.mjs, copied unchanged). Country and library codes: ITEM_COUNTRY_CODE (IN)
// and ITEM_LIBRARY_CODE (2CQR). An existing 2APL image on the tag keeps its header; only the item ID changes.
//
// Start: node reader-agent/agent.js   (or npm run reader). Port: READER_AGENT_PORT.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeItemId, decodeItemId, TAGGING_WRITE_BYTES } from './sdk/itemId.mjs';

const VERSION = '1.4.0';
const COUNTRY = process.env.ITEM_COUNTRY_CODE || 'IN';
const LIBRARY = process.env.ITEM_LIBRARY_CODE || '2CQR';
const PORT = Number(process.env.READER_AGENT_PORT || 47800);
const here = path.dirname(fileURLToPath(import.meta.url));
// Started hidden by the Windows setup (install.ps1) there is no window: lines go to agent.log next to this file (kept small)
const LOG_FILE = process.env.READER_AGENT_HIDDEN ? path.join(here, 'agent.log') : null;
if (LOG_FILE) { try { if (fs.statSync(LOG_FILE).size > 512 * 1024) fs.writeFileSync(LOG_FILE, ''); } catch { /* no log yet */ } }
const log = (...a) => {
  const line = [new Date().toLocaleString(), ...a].join(' ');
  if (LOG_FILE) { try { fs.appendFileSync(LOG_FILE, `${line}
`); } catch { /* ignore */ } } else console.log(line);
};

const state = {
  readers: [],          // names of the connected readers
  card: null,           // { reader, uid } while a tag lies on a reader
  lastTag: null,        // { seq, uid, reader, at }
  lastError: null,      // { message, at }
  watcher: 'starting',  // starting | running | stopped
};
let seq = 0;
const clients = new Set();
let watcherProc = null;
const jobs = new Map(); // job id -> resolve
let jobSeq = 0;

const status = () => ({
  agent: '2cqr-reader-agent', version: VERSION, pid: process.pid, canWrite: true, dataModel: '2APL', online: state.readers.length > 0,
  reader: state.readers[0] || null, readers: state.readers, card: state.card, lastTag: state.lastTag,
  lastError: state.lastError, watcher: state.watcher,
});
function send(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
const changed = () => send('status', status());

// ---- the reader watcher (PowerShell + winscard.dll) ----
function startWatcher() {
  if (process.platform !== 'win32') {
    state.watcher = 'stopped';
    state.lastError = { message: 'The reader agent needs Windows (it uses the Windows smart card service).', at: new Date().toISOString() };
    log(state.lastError.message);
    return;
  }
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'pcsc.ps1')], { windowsHide: true });
  state.watcher = 'running';
  watcherProc = ps;
  let buf = '';
  ps.stdout.setEncoding('utf8');
  ps.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  });
  ps.stderr.setEncoding('utf8');
  ps.stderr.on('data', (d) => { const m = String(d).trim(); if (m) { log('watcher:', m); state.lastError = { message: m.slice(0, 300), at: new Date().toISOString() }; } });
  ps.on('exit', (code) => {
    log(`Reader watcher stopped (code ${code}). Starting it again in 3 seconds.`);
    state.watcher = 'stopped';
    watcherProc = null;
    state.readers = [];
    state.card = null;
    for (const done of jobs.values()) done({ ok: false, error: 'The reader watcher stopped. Try again.' });
    jobs.clear();
    changed();
    setTimeout(startWatcher, 3000);
  });
}

function onLine(line) {
  const [kind, ...p] = line.split('\t');
  if (kind === 'READERS') {
    let names = [];
    try { names = JSON.parse(p[0] || '[]'); } catch { /* keep empty */ }
    state.readers = names;
    if (state.card && !names.includes(state.card.reader)) state.card = null;
    log(names.length ? `Reader online: ${names.join(', ')}` : 'No reader connected (offline).');
    changed();
  } else if (kind === 'CARD') {
    const [reader, uid, , type] = p;
    state.card = { reader, uid, type: type || 'unknown' };
    state.lastTag = { seq: ++seq, uid, reader, type: type || 'unknown', at: new Date().toISOString() };
    log(`Tag read: ${uid} (${type || 'unknown type'})`);
    send('tag', state.lastTag);
    changed();
  } else if (kind === 'NOUID') {
    const [reader, err] = p;
    state.card = { reader, uid: null };
    state.lastError = { message: `A tag was placed but its number could not be read (${err}). This tag type may not be supported by the reader.`, at: new Date().toISOString() };
    log(state.lastError.message);
    send('tagerror', state.lastError);
    changed();
  } else if (kind === 'REMOVED') {
    state.card = null;
    changed();
  } else if (['WRITTEN', 'WRITEFAIL', 'MEM', 'READFAIL'].includes(kind)) {
    const done = jobs.get(p[0]);
    jobs.delete(p[0]);
    const r = kind === 'WRITTEN' ? { ok: true, uid: p[1], type: p[2] }
      : kind === 'MEM' ? { ok: true, hex: p[1] || '' }
        : { ok: false, error: p.slice(1).join(' ') };
    if (kind === 'WRITEFAIL' || kind === 'READFAIL') log(`${kind === 'READFAIL' ? 'Read' : 'Write'} failed: ${r.error}`);
    done?.(r);
  } else if (kind === 'ERROR') {
    state.lastError = { message: p.join(' '), at: new Date().toISOString() };
    log('Reader error:', state.lastError.message);
  }
}

/** Sends one command to the reader watcher and waits for its answer. */
function job(kind, uid, arg) {
  return new Promise((resolve) => {
    if (!watcherProc) { resolve({ ok: false, error: 'The reader watcher is not running.' }); return; }
    const id = String(++jobSeq);
    const timer = setTimeout(() => { jobs.delete(id); resolve({ ok: false, error: 'The reader did not answer in time. Keep the tag still on the reader and try again.' }); }, 10000);
    jobs.set(id, (r) => { clearTimeout(timer); resolve(r); });
    watcherProc.stdin.write(`${kind}\t${id}\t${uid}\t${arg}\n`);
  });
}

/** ISO 15693 tags (library book tags) have an 8-byte UID, as the SDK's guessProtocol decides. */
const isIso15693 = (uid, type) => type === 'iso15693' || String(uid).length === 16;

/** Writes `text` to the tag `uid` on the reader. Resolves { ok, uid, type, model } or { ok: false, error }. */
async function writeTag(uid, text) {
  if (!state.card || state.card.uid !== uid) return { ok: false, error: 'That tag is not on the reader. Place it on the reader and try again.' };
  if (!isIso15693(uid, state.card.type)) {
    // MIFARE / NTAG cards: plain text, as before
    const r = await job('WRITE', uid, Buffer.from(text, 'ascii').toString('hex').toUpperCase());
    if (r.ok) log(`Tag ${uid} written (${r.type}, plain text): ${text}`);
    return r;
  }
  // ISO 15693 book tag: 2APL, built by the SDK encoder on top of what the tag holds now
  const t0 = Date.now();
  let image; let current;
  try {
    const cur = await job('READ', uid, TAGGING_WRITE_BYTES);
    current = cur.ok && cur.hex && cur.hex.length >= TAGGING_WRITE_BYTES * 2 ? Buffer.from(cur.hex, 'hex') : undefined;
    image = encodeItemId(text, { format: '2APL', current, country: COUNTRY, library: LIBRARY }).data;
  } catch (e) {
    return { ok: false, error: e.message };
  }
  // The image must decode to exactly this item ID before anything is written
  const d = decodeItemId(image, '2APL');
  if (d.itemId !== text) return { ok: false, error: `Could not build the 2APL data for ${text}.` };
  // Only the 4-byte blocks that change are written (a blank tag needs about half of them); each is read back and checked
  const mask = Array.from({ length: image.length / 4 }, (_, i) => (current && current.subarray(i * 4, i * 4 + 4).equals(image.subarray(i * 4, i * 4 + 4)) ? '0' : '1')).join('');
  const w = await job('WRITERAW', uid, `${image.toString('hex').toUpperCase()}\t${mask}`);
  if (!w.ok) return w;
  log(`Tag ${uid} written (ISO 15693, 2APL): ${d.itemId} ${d.country}/${d.library}, ${mask.split('1').length - 1} blocks, ${Date.now() - t0} ms`);
  return { ok: true, uid, type: 'iso15693', model: '2APL', itemId: d.itemId, country: d.country, library: d.library };
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 4096) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}

// ---- which pages may use the agent ----
// Only this PC can reach the agent (127.0.0.1), but any web page open in its browser could call it. So only the
// 2CQR page may: by default one served from this PC or the local network (localhost, 10.x, 172.16-31.x, 192.168.x,
// or a one-word intranet name), and the live 2CQR site below. Another 2CQR server with a domain name must be listed
// in READER_AGENT_ORIGINS, e.g.
//   READER_AGENT_ORIGINS=https://2cqr.library.example
const DEFAULT_ORIGINS = ['https://dataentry.2cqr.in'];
const EXTRA_ORIGINS = new Set([...DEFAULT_ORIGINS, ...String(process.env.READER_AGENT_ORIGINS || '').split(',')].map((s) => s.trim().replace(/\/$/, '')).filter(Boolean));
const LOCAL_HOST = /^(localhost|127(\.\d{1,3}){3}|\[::1\]|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|[a-z0-9-]+)$/i;
function originAllowed(origin) {
  if (!origin) return true; // not a web page (another program on this PC)
  if (EXTRA_ORIGINS.has(origin)) return true;
  try { const u = new URL(origin); return /^https?:$/.test(u.protocol) && LOCAL_HOST.test(u.hostname); } catch { return false; }
}
// A page that renames its own address to 127.0.0.1 (DNS rebinding) still sends its own host name: refused
const hostAllowed = (host) => new RegExp(`^(127\\.0\\.0\\.1|localhost|\\[::1\\])(:${PORT})?$`, 'i').test(String(host || ''));
const refusedOrigins = new Set();

// ---- the local HTTP service the 2CQR page talks to ----
const server = http.createServer((req, res) => {
  const origin = req.headers.origin;
  if (!hostAllowed(req.headers.host) || !originAllowed(origin)) {
    if (origin && !refusedOrigins.has(origin)) {
      refusedOrigins.add(origin);
      log(`Refused a request from ${origin}. If this is your 2CQR server, start the agent with READER_AGENT_ORIGINS=${origin}`);
    }
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'This page may not use the RFID reader agent.' }));
    return;
  }
  if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status()));
  } else if (url.pathname === '/write' && req.method === 'POST') {
    readBody(req).then(async (b) => {
      const uid = String(b.uid || '').toUpperCase();
      const text = String(b.text ?? '');
      let r;
      if (!/^[0-9A-F]{4,40}$/.test(uid)) r = { ok: false, error: 'No tag ID given.' };
      else if (!text || text.length > (isIso15693(uid, state.card?.type) ? 16 : 40) || !/^[ -~]+$/.test(text)) r = { ok: false, error: `The text to write must be 1 to ${isIso15693(uid, state.card?.type) ? 16 : 40} plain letters, digits or signs.` };
      else r = await writeTag(uid, text);
      res.writeHead(r.ok ? 200 : 409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r));
    });
  } else if (url.pathname === '/events') {
    // A few tabs of the app need one stream each; many more means something is misbehaving
    if (clients.size >= 20) { res.writeHead(429, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Too many open connections. Close some tabs of the app.' })); return; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
    res.write(`retry: 2000\nevent: status\ndata: ${JSON.stringify(status())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
  } else {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found. Use /status or /events.' }));
  }
});
// Keeps the event streams open through proxies and idle timeouts
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 15000);

// Another agent already on the port: an older version is asked to make room (a newer start replaces it)
let tries = 0;
server.on('error', async (e) => {
  if (e.code !== 'EADDRINUSE') { log('Agent error:', e.message); process.exit(1); }
  if (tries++ === 0) {
    try {
      const other = await (await fetch(`http://127.0.0.1:${PORT}/status`)).json();
      if (other.agent === '2cqr-reader-agent' && other.version === VERSION) {
        // The same agent already runs (e.g. started with Windows): nothing to do, the page already uses it
        log(`Reader agent ${VERSION} is already running (pid ${other.pid}). This copy stops.`);
        process.exit(0);
      } else if (other.agent === '2cqr-reader-agent' && other.pid) {
        log(`Reader agent ${other.version} is already running (pid ${other.pid}). Replacing it with ${VERSION}.`);
        try { process.kill(other.pid); } catch { /* it may have stopped already */ }
      } else if (other.agent === '2cqr-reader-agent') {
        log(`An older reader agent (${other.version}) is running. Close its window (or end "node reader-agent/agent.js" in Task Manager), then start this again.`);
        process.exit(1);
      }
    } catch { /* not an agent */ }
    setTimeout(() => server.listen(PORT, '127.0.0.1'), 1500);
    return;
  }
  log(`Port ${PORT} is in use by another program. Set READER_AGENT_PORT to use another port.`);
  process.exit(1);
});
server.on('listening', () => {
  log(`2CQR reader agent ${VERSION} on http://127.0.0.1:${PORT} (status: /status)`);
  startWatcher();
});
server.listen(PORT, '127.0.0.1');
