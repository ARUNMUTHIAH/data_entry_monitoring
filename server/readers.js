// RFID reader status of each operator PC, as last reported by the operator screen (every 30 seconds with the
// activity heartbeat). Kept in memory: it is live information, and an unknown state simply means "not heard yet".

import { timeLabel } from './time.js';

const STALE_MS = 90 * 1000; // no report for this long: the screen is closed, so the reader state is unknown
const reports = new Map(); // operator code -> { agent, online, name, at, since }

/** Stores what the operator screen reported. body.reader: { agent, online, name } */
export function noteReader(code, r) {
  if (!r || typeof r !== 'object') return;
  const prev = reports.get(code);
  const agent = !!r.agent;
  const online = agent && !!r.online;
  const name = typeof r.name === 'string' ? r.name.slice(0, 120) : null;
  const now = Date.now();
  const same = prev && prev.agent === agent && prev.online === online && now - prev.at < STALE_MS;
  reports.set(code, { agent, online, name, at: now, since: same ? prev.since : now });
}

/**
 * The reader of an operator's PC: { state: 'online' | 'offline' | 'no-agent' | 'unknown', label, tone, title, name }
 */
export function readerOf(code) {
  const r = reports.get(code);
  if (!r || Date.now() - r.at > STALE_MS) return { state: 'unknown', label: 'Reader —', tone: 'gray', title: 'Not reported: the operator screen is not open.', name: null };
  const since = timeLabel(r.since);
  if (r.online) return { state: 'online', label: 'Reader online', tone: 'green', title: `${r.name || 'RFID reader'} connected since ${since}`, name: r.name };
  if (r.agent) return { state: 'offline', label: 'Reader offline', tone: 'red', title: `No RFID reader plugged in since ${since}`, name: null };
  return { state: 'no-agent', label: 'Reader offline', tone: 'red', title: `The reader agent is not running on this PC (since ${since})`, name: null };
}
