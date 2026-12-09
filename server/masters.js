// Masters (admin): the lists behind the drop-downs of the New record form, e.g. Library, Location, Shelf, Rack.
// Each list is the options of its drop-down field in the form settings, so what is added here shows at once in the
// Library (…) drop-down when books are entered. Renaming a value also changes it on the books already saved with it
// (not on books already exported to SOUL, which are locked).
import { db, COLUMNS, customColumnOf, isCustomKey } from './db.js';
import { getConfig, saveConfig } from './formConfig.js';

// Drop-downs that are not plain lists: the classification schemes are fixed, and Department carries class numbers
const NOT_A_MASTER = new Set(['classScheme', 'ddc']);
const MAX_OPTIONS = 500;
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const clean = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');
const VALUE_RE = /^[\p{L}\p{N}][\p{L}\p{N} .,'&()/-]*$/u;

/** The form's drop-downs that are masters; the Library list first. */
const masterFields = () => getConfig().fields
  .filter((f) => f.type === 'select' && !NOT_A_MASTER.has(f.key))
  .sort((a, b) => (b.key === 'c_library') - (a.key === 'c_library'));

/** Where a field's value is kept on the books row: [column, inJson] (a field the admin added is also in custom_fields). */
function storageOf(key) {
  if (COLUMNS[key]) return { col: COLUMNS[key], json: false };
  if (isCustomKey(key)) return { col: customColumnOf(key), json: true };
  return { col: null, json: false };
}

/** How many saved books use each value of a field: { value: count } */
async function usage(key) {
  const { col, json } = storageOf(key);
  const expr = col ? `\`${col}\`` : json ? `JSON_UNQUOTE(JSON_EXTRACT(custom_fields, '$."${key}"'))` : null;
  if (!expr) return {};
  const [rows] = await db().query(`SELECT ${expr} v, COUNT(*) n FROM books WHERE ${expr} IS NOT NULL AND ${expr} <> '' GROUP BY v`);
  return Object.fromEntries(rows.map((r) => [r.v, Number(r.n)]));
}

export async function listMasters() {
  const fields = masterFields();
  const used = await Promise.all(fields.map((f) => usage(f.key).catch(() => ({}))));
  return {
    masters: fields.map((f, i) => ({
      key: f.key, label: f.label, visible: !!f.visible, section: f.section,
      options: f.options || [],
      // Values typed the same apart from upper/lower case count together
      usage: (f.options || []).map((o) => Object.entries(used[i]).filter(([v]) => v.toLowerCase() === o.toLowerCase()).reduce((n, [, c]) => n + c, 0)),
    })),
  };
}

/**
 * Saves a master list. body: { options: [values in order], renames: { old: new } }.
 * Renamed values are changed on the saved books too.
 */
export async function saveMaster(key, body = {}, user) {
  const fd = masterFields().find((f) => f.key === key);
  if (!fd) throw bad('That list is not a drop-down on the New record form.', 404);
  const list = Array.isArray(body.options) ? body.options.map(clean) : null;
  if (!list) throw bad('The list could not be read.');
  if (list.length > MAX_OPTIONS) throw bad(`A list can have at most ${MAX_OPTIONS} values.`);
  const seen = new Set();
  for (const v of list) {
    if (!v) throw bad(`${fd.label}: a value is empty. Type a name or delete the row.`);
    if (v.length > 80) throw bad(`${fd.label}: "${v.slice(0, 30)}…" is too long (at most 80 characters).`);
    if (!VALUE_RE.test(v)) throw bad(`${fd.label}: "${v}" — use letters, digits, spaces and . , ' & ( ) / - only, starting with a letter or digit.`);
    const k = v.toLowerCase();
    if (seen.has(k)) throw bad(`${fd.label}: "${v}" is in the list twice.`);
    seen.add(k);
  }
  // Renames: only from a value that was in the list to one that is in the new list
  const renames = Object.entries(body.renames && typeof body.renames === 'object' ? body.renames : {})
    .map(([from, to]) => [clean(from), clean(to)])
    .filter(([from, to]) => from && to && from !== to && (fd.options || []).includes(from) && list.includes(to));

  const before = fd.options || [];
  const config = getConfig();
  const next = { ...config, version: (config.version || 0) + 1, updatedAt: new Date().toISOString(), fields: config.fields.map((x) => (x.key === key ? { ...x, options: list } : x)) };
  // A default value that was removed from the list: the field starts empty instead
  const f2 = next.fields.find((x) => x.key === key);
  if (f2.defaultValue && !list.includes(f2.defaultValue)) {
    const renamedTo = renames.find(([from]) => from === f2.defaultValue)?.[1];
    f2.defaultValue = renamedTo || '';
  }
  await saveConfig(next, user?.name || 'admin');

  // The saved books follow a renamed value (not those exported to SOUL)
  let changedBooks = 0;
  const { col, json } = storageOf(key);
  for (const [from, to] of renames) {
    const sets = []; const args = [];
    if (col) { sets.push(`\`${col}\` = ?`); args.push(to); }
    if (json) { sets.push(`custom_fields = JSON_SET(custom_fields, '$."${key}"', ?)`); args.push(to); }
    if (!sets.length) continue;
    const where = col ? `\`${col}\` = ?` : `JSON_UNQUOTE(JSON_EXTRACT(custom_fields, '$."${key}"')) = ?`;
    const [r] = await db().query(`UPDATE books SET ${sets.join(', ')} WHERE ${where} AND status NOT IN ('exported', 'loaded')`, [...args, from]);
    changedBooks += r.affectedRows || 0;
  }

  await db().query('INSERT INTO audit_log SET ?', [{
    user_code: user?.id || null, action: 'master.save', entity: 'form_field', entity_id: key,
    old_value: JSON.stringify({ options: before }),
    new_value: JSON.stringify({ options: list, renames: Object.fromEntries(renames), changedBooks }),
  }]).catch((e) => console.error('Audit:', e.message));
  return { ...(await listMasters()), changedBooks };
}
