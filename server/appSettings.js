// Settings of the whole application that are not project targets: login security (auto logout when idle) and
// database backups. Kept in MySQL (app_settings: one JSON value per key) and cached in memory.
import { db } from './db.js';

const DEFAULTS = {
  // Auto logout: a login with no keyboard or mouse for this many hours is ended. 0 = never.
  security: { idleLogoutHours: 1 },
  // Automatic backups: how often, at what library time, how many automatic backups to keep, and the folder
  // on the server they are saved in ('' = the default folder)
  backup: { auto: true, frequency: 'daily', time: '21:00', weekday: 'Sun', keep: 14, folder: '' },
};
const cache = new Map();

export async function loadAppSettings() {
  const [rows] = await db().query('SELECT setting_key, value FROM app_settings');
  cache.clear();
  for (const r of rows) {
    try { cache.set(r.setting_key, typeof r.value === 'string' ? JSON.parse(r.value) : r.value); } catch { /* bad row: defaults */ }
  }
}

/** The settings for a key, with defaults for anything missing. */
export const appSetting = (key) => ({ ...DEFAULTS[key], ...(cache.get(key) || {}) });

export async function saveAppSetting(key, value, by) {
  const next = { ...appSetting(key), ...value };
  await db().query(
    'INSERT INTO app_settings (setting_key, value, updated_by) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value), updated_by = VALUES(updated_by), updated_at = UTC_TIMESTAMP()',
    [key, JSON.stringify(next), by || null]);
  cache.set(key, next);
  return next;
}

/** Minutes of no activity after which a login ends (0 = never). */
export const idleLogoutMinutes = () => Math.round(Number(appSetting('security').idleLogoutHours || 0) * 60);
