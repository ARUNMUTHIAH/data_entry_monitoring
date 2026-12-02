// Reference lists kept in MySQL and cached in memory for the checks:
// approved publishers and authors, common misspellings, and the quality checks the admin turned on.
// Call loadRefData() at start and after any change.
import { db } from './db.js';
import { setReferenceWords } from './spell.js';

let publishers = []; // approved names only
let authors = [];
let corrections = {}; // wrong -> correct
let checks = []; // quality_checks rows

export const approvedPublishers = () => publishers;
export const approvedAuthors = () => authors;
export const qualityChecks = () => checks;
/** { isbn: true, spell: false, ... } */
export const enabledChecks = () => Object.fromEntries(checks.map((c) => [c.check_key, !!c.enabled]));
export const checkParams = (key) => {
  const c = checks.find((x) => x.check_key === key);
  if (!c?.params) return {};
  return typeof c.params === 'string' ? JSON.parse(c.params) : c.params;
};

export async function loadRefData() {
  const pool = db();
  const [[p], [a], [s], [q]] = await Promise.all([
    pool.query("SELECT name FROM approved_publishers WHERE status = 'approved' ORDER BY name"),
    pool.query("SELECT name FROM approved_authors WHERE status = 'approved' ORDER BY name"),
    pool.query('SELECT wrong, correct FROM spelling_corrections'),
    pool.query('SELECT * FROM quality_checks ORDER BY sort_order, check_key'),
  ]);
  publishers = p.map((r) => r.name);
  authors = a.map((r) => r.name);
  corrections = Object.fromEntries(s.map((r) => [r.wrong.toLowerCase(), r.correct]));
  checks = q;
  setReferenceWords({ corrections, names: [...publishers, ...authors] });
}

/** A publisher or author an operator typed that is not on the list goes in as "pending" for the admin to approve. */
export async function notePendingName(kind, name, by) {
  const table = kind === 'author' ? 'approved_authors' : 'approved_publishers';
  const v = String(name || '').trim();
  if (!v || v.length > 255) return;
  await db().query("INSERT IGNORE INTO ?? (name, status, added_by) VALUES (?, 'pending', ?)", [table, v, by || null]);
}
