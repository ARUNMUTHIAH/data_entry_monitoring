import { useEffect, useState } from 'react';

/*
 * The RFID reader agent running on this PC (reader-agent/agent.js). Card readers such as the HID OMNIKEY 5022
 * do not type like a keyboard, so the agent reads them and passes each tag to this page.
 * One connection is shared by the whole page; it reconnects by itself when the agent starts later.
 *
 * Status: { agent: 'connecting' | 'running' | 'missing', online, reader }
 *   agent missing  = the agent program is not running on this PC
 *   online false   = the agent runs but no reader is plugged in
 */

const URL_KEY = '2cqr-reader-agent';
export const agentUrl = () => {
  try { return localStorage.getItem(URL_KEY) || 'http://127.0.0.1:47800'; } catch { return 'http://127.0.0.1:47800'; }
};

let status = { agent: 'connecting', online: false, reader: null, card: null };
let es = null;
let retry = null;
const statusSubs = new Set();
const tagSubs = new Set();
const errorSubs = new Set();

const setStatus = (s) => {
  status = { ...status, ...s };
  statusSubs.forEach((f) => f(status));
};

function connect() {
  clearTimeout(retry);
  if (es) es.close();
  es = new EventSource(`${agentUrl()}/events`);
  es.addEventListener('status', (e) => {
    try {
      const d = JSON.parse(e.data);
      setStatus({ agent: 'running', online: !!d.online, reader: d.reader || null, card: d.card?.uid ? d.card : null, canWrite: !!d.canWrite });
    } catch { /* ignore a bad message */ }
  });
  es.addEventListener('tag', (e) => {
    try { const d = JSON.parse(e.data); if (d.uid) tagSubs.forEach((f) => f(d.uid, d)); } catch { /* ignore */ }
  });
  es.addEventListener('tagerror', (e) => {
    try { const d = JSON.parse(e.data); errorSubs.forEach((f) => f(d.message)); } catch { /* ignore */ }
  });
  es.onerror = () => {
    setStatus({ agent: 'missing', online: false, reader: null, card: null });
    // The browser retries by itself while the stream is CONNECTING; start again if it gave up
    if (es.readyState === EventSource.CLOSED) retry = setTimeout(connect, 3000);
  };
}
const ensure = () => { if (!es && typeof EventSource !== 'undefined') connect(); };

export const readerStatus = () => status;

/** Writes text (the accession number) to the tag `uid` lying on the reader, read back to check. -> { ok, uid, type } */
export async function writeTag(uid, text) {
  if (status.agent === 'running' && !status.canWrite) {
    throw new Error('The RFID reader agent on this PC is an old version that cannot write tags. Close it and start it again ("npm run reader").');
  }
  let res;
  try {
    // text/plain: a simple request, so no CORS preflight is needed (the agent reads the JSON all the same)
    res = await fetch(`${agentUrl()}/write`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ uid, text }) });
  } catch {
    throw new Error('The RFID reader agent is not running on this PC.');
  }
  if (res.status === 404) throw new Error('The RFID reader agent on this PC is an old version that cannot write tags. Close it and start it again ("npm run reader").');
  const d = await res.json().catch(() => ({}));
  if (!d.ok) throw new Error(d.error || 'The tag could not be written.');
  return d;
}

/** Calls fn(uid) for each tag read by the reader agent. Returns the unsubscribe function. */
export function onAgentTag(fn, onError) {
  ensure();
  tagSubs.add(fn);
  if (onError) errorSubs.add(onError);
  return () => { tagSubs.delete(fn); if (onError) errorSubs.delete(onError); };
}

/** The reader status, kept up to date. */
export function useReaderStatus() {
  const [s, setS] = useState(status);
  useEffect(() => {
    ensure();
    statusSubs.add(setS);
    setS(status);
    return () => statusSubs.delete(setS);
  }, []);
  return s;
}

/** Why the agent cannot be reached, and what to do (shown wherever the reader is "not connected") */
export const AGENT_MISSING = 'The card reader agent is not running on this PC. Set it up once: download the reader setup, unzip it and double-click "Install-Reader". '
  + 'After that it starts by itself with Windows, and this page finds the reader as soon as it is plugged in. '
  + 'If it is set up but still not found: allow this site to use devices on the local network (icon left of the web address, Site settings, "Local network access", Allow), then reload.';
/** The one-time setup for a PC (made by "npm run pack-reader", served with the web app) */
export const AGENT_SETUP_URL = '/reader-setup.zip';

/** What to show for a status: { label, tone, title } */
export function readerLabel(s) {
  if (s.agent === 'running' && s.online) return { label: 'Reader online', tone: 'green', title: s.reader || 'RFID reader connected' };
  if (s.agent === 'running') return { label: 'Reader offline', tone: 'red', title: 'No RFID reader is plugged in. Connect the reader to this PC.' };
  if (s.agent === 'missing') return { label: 'Reader offline', tone: 'red', title: AGENT_MISSING };
  return { label: 'Reader…', tone: 'gray', title: 'Looking for the RFID reader' };
}
