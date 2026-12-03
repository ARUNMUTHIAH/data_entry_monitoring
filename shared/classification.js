// Classification schemes for the class number on a book record. Shared by the server and the React app.
// The operator picks the scheme (field "classScheme"); the class number box (field "ddc") follows it.
// The DDC suggestion and the "differs from the suggestion" check are for DDC only.

import { fromDdc } from './concordance.js';

export const SCHEMES = {
  DDC: { name: 'Dewey Decimal Classification', example: '005.133', help: 'Three digits, then a point and more digits if needed.', pattern: /^\d{3}(\.\d+)?$/ },
  LCC: { name: 'Library of Congress Classification', example: 'QA76.73.C15', help: '1 to 3 capital letters, a number, then cutters such as .C15.', pattern: /^[A-Z]{1,3}\s?\d{1,4}(\.\d+)?(\s?\.?[A-Z]\d+[A-Z]?)*(\s\d{4})?$/i },
  UDC: { name: 'Universal Decimal Classification', example: '004.43', help: 'Digits with points; signs such as : + / ( ) " = may join numbers.', pattern: /^[\d.:+/()"=\-\s'*A-Za-z]+$/ },
  CC: { name: 'Colon Classification', example: '2:51', help: 'Main class, then facets joined by : ; , . and \'.', pattern: /^[0-9A-Za-zΔ.:;,'"&()\-\s]+$/ },
};
export const SCHEME_CODES = Object.keys(SCHEMES);
export const schemeLabel = (code) => (SCHEMES[code] ? `${code} · ${SCHEMES[code].name}` : code);

/** The scheme of a record: what the operator picked, else the field's default, else DDC. */
export function schemeOf(values, config) {
  const v = String(values?.classScheme || '').toUpperCase();
  if (SCHEMES[v]) return v;
  const fd = config?.fields?.find((f) => f.key === 'classScheme');
  return fd?.visible === false || !SCHEMES[fd?.defaultValue] ? 'DDC' : fd.defaultValue;
}

/** "DDC class number" -> "LCC class number" when LCC is chosen; a custom label gets the scheme added. */
export function classLabel(label, scheme) {
  const l = String(label || 'Class number');
  if (/\b(DDC|LCC|UDC|CC)\b/.test(l)) return l.replace(/\b(DDC|LCC|UDC|CC)\b/, scheme);
  return `${l} (${scheme})`;
}

/** True when the number looks like the scheme's format (a light check, only to catch slips). */
export const classLooksRight = (scheme, value) => !value || (SCHEMES[scheme]?.pattern.test(String(value).trim()) ?? true);

/**
 * Class numbers per option of the class number drop-down (e.g. "Department"), set by the admin:
 *   field.classCodes = { Chemistry: { DDC: '540', LCC: 'QD', UDC: '54', CC: 'E' }, ... }
 * The operator picks the option (it stays as picked); the call number uses its number in the chosen scheme.
 */
export const MAX_CODE = 40;
export function cleanClassCodes(raw, options) {
  const out = {};
  for (const o of options || []) {
    const row = raw?.[o];
    if (!row || typeof row !== 'object') continue;
    const r = {};
    for (const s of SCHEME_CODES) { const v = String(row[s] ?? '').trim().slice(0, MAX_CODE); if (v) r[s] = v; }
    if (Object.keys(r).length) out[o] = r;
  }
  return out;
}

/** The class number of a record in its scheme: the chosen option's number when the admin set one, else the value itself. */
export function classNumberOf(values, config) {
  const v = String(values?.ddc ?? '').trim();
  const fd = config?.fields?.find((f) => f.key === 'ddc');
  const row = fd?.type === 'select' ? fd.classCodes?.[v] : null;
  return (row && String(row[schemeOf(values, config)] || '').trim()) || v;
}

/** True when the class number drop-down has numbers per scheme for its options. */
export const hasClassCodes = (config) => {
  const fd = config?.fields?.find((f) => f.key === 'ddc');
  return fd?.type === 'select' && Object.keys(fd.classCodes || {}).length > 0;
};

/* ---------- Book number ----------
 * The part of the call number that tells books with the same class number apart. It is the same whatever the
 * classification scheme: changing the scheme changes only the class number part of the call number.
 *   surname3 (default): first three letters of the author surname          "Kernighan, Brian W." -> KER
 *   cutter:             Library of Congress Cutter number + work mark      "Kernighan" + "The C programming…" -> K47c
 */
export const BOOK_NUMBER_STYLES = {
  surname3: 'First three letters of the author surname (KER)',
  cutter: 'Cutter number, as in WorldCat and the Library of Congress (K47c)',
};
const fieldOf = (config, key) => config?.fields?.find((f) => f.key === key);
export const bookNumberStyle = (config) => (fieldOf(config, 'bookNumber')?.style === 'cutter' ? 'cutter' : 'surname3');

const lettersOnly = (s) => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').replace(/[^A-Za-z]/g, '').toLowerCase();
const ARTICLES = /^(the|a|an|le|la|les|l'|el|los|las|il|lo|gli|der|die|das|ein|eine)\s+/i;
/** "Kernighan, Brian W." -> "kernighan"; no author -> the title without its first article (the main entry is then the title). */
function entryWord(author, title) {
  const a = String(author || '').split(';')[0].trim();
  // "Kernighan, Brian W." -> Kernighan; "Brian W. Kernighan" (not surname first) -> Kernighan
  const surname = a.includes(',') ? a.split(',')[0] : a.split(/\s+/).pop();
  return lettersOnly(surname) || lettersOnly(String(title || '').trim().replace(ARTICLES, '').split(/\s+/)[0]);
}

/** Library of Congress Cutter table (LC Classification and Shelflisting Manual G 63): initial letter + 2 digits. */
export function lcCutter(word) {
  const w = lettersOnly(word);
  if (!w) return '';
  const pick = (c, ranges) => { for (const [to, d] of ranges) if (c <= to) return d; return 9; };
  const first = w[0];
  let i = 1;
  let d1;
  if ('aeiou'.includes(first)) d1 = pick(w[1] || 'a', [['c', 2], ['k', 3], ['m', 4], ['o', 5], ['q', 6], ['r', 7], ['t', 8]]);
  else if (first === 's') {
    if (w[1] === 'c' && w[2] === 'h') { d1 = 3; i = 2; } else d1 = pick(w[1] || 'a', [['c', 2], ['d', 3], ['g', 4], ['l', 5], ['s', 6], ['t', 7], ['v', 8]]);
  } else if (first === 'q') {
    if (w[1] === 'u') { i = 2; d1 = pick(w[2] || 'a', [['d', 3], ['h', 4], ['n', 5], ['q', 6], ['s', 7], ['x', 8]]); } else d1 = 2;
  } else d1 = pick(w[1] || 'a', [['d', 3], ['h', 4], ['n', 5], ['q', 6], ['t', 7], ['x', 8]]);
  const next = w[i + 1];
  const d2 = next ? pick(next, [['d', 3], ['h', 4], ['l', 5], ['o', 6], ['s', 7], ['v', 8]]) : '';
  if (!w[1]) return first.toUpperCase();
  return `${first.toUpperCase()}${d1}${d2}`;
}

/** First letter of the title, leaving out a first article: "The C programming language" -> "c". */
export const workMark = (title) => lettersOnly(String(title || '').trim().replace(ARTICLES, '').split(/\s+/)[0]).slice(0, 1);

/** Old style: first three letters of the author's surname, in capitals ("Smith, John" -> "SMI"). */
export const surname3 = (author) => String(author || '').split(',')[0].replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase();

/** The book number the system makes for a record. The same for every classification scheme. */
export function bookNumberFrom(values, style = 'surname3') {
  if (typeof values !== 'object' || values === null) values = { author: values };
  // No author (an edited book, a report): the title is the main entry, so its first word gives the letters
  if (style !== 'cutter') return surname3(values.author) || lettersOnly(String(values.title || '').trim().replace(ARTICLES, '')).slice(0, 3).toUpperCase();
  const cutter = lcCutter(entryWord(values.author, values.title));
  return cutter ? cutter + (values.author ? workMark(values.title) : '') : '';
}

/**
 * Book number and call number are filled by the system (from the ISBN lookup, the author and the class number)
 * and the operator may change them: the box is always editable, and what is in it is saved. An empty box means
 * "made by the system".
 */
export const typedByOperator = (fd) => fd?.auto === 'bookNumber' || fd?.auto === 'callNumber';

/** What the system would make as book number for these values. */
export const suggestedBookNumber = (values, config) => bookNumberFrom(values, bookNumberStyle(config));

/** The book number of a record: what is in the box, else what the system makes. */
export const bookNumberOf = (values, config) => String(values?.bookNumber ?? '').trim() || suggestedBookNumber(values, config);

/** What the system would make: class number (in the chosen scheme) + book number, e.g. "005.133 K47c". */
export function callNumberOf(values, config) {
  const c = classNumberOf(values, config);
  const b = bookNumberOf(values, config);
  return c && b ? `${c} ${b}` : '';
}

/* ---------- Class numbers from the catalogues ---------- */

/** "QA76.73.C15 K47 1988" -> { cls: "QA76.73.C15", book: "K47 1988" }. */
export function splitLcc(raw) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  const m = s.match(/^([A-Z]{1,3}\s?\d{1,4}(?:\.\d+)?(?:\.[A-Z]\d+[A-Z]?)?)\s*(.*)$/i);
  if (!m) return { cls: s, book: '' };
  return { cls: m[1].replace(/\s+/g, ''), book: m[2].replace(/^\./, '').trim() };
}

/** The class number of every scheme from a DDC and an LCC number: UDC and CC are made from the DDC (see concordance.js). */
export function classesFrom(ddc, lcc) {
  const out = {};
  if (ddc) out.DDC = ddc;
  if (lcc) out.LCC = splitLcc(lcc).cls;
  for (const s of ['UDC', 'CC']) { const v = fromDdc(ddc, s); if (v) out[s] = v; }
  return out;
}

/** Book number and call number as they are saved: what is in the box (filled or changed), else made by the system. */
export function derivedNumbers(values, config) {
  const bookNumber = bookNumberOf(values, config);
  const callNumber = String(values?.callNumber ?? '').trim() || callNumberOf(values, config);
  return { bookNumber, callNumber };
}

/** What the system makes for a field that follows other fields: bookNumber or callNumber. */
export const suggestedNumber = (key, values, config) => (key === 'bookNumber' ? suggestedBookNumber(values, config) : callNumberOf(values, config));

/**
 * Keeps the book number and call number up to date while the record is filled (ISBN lookup, author, class number,
 * scheme). A box follows while it is empty or still holds what the system made; once the operator types their own
 * value it is left alone. `prev` = values before the change, `next` = after (changed in place). Returns the keys filled.
 */
export function followNumbers(prev, next, config, { changed = null, auto = new Set() } = {}) {
  const filled = [];
  for (const key of ['bookNumber', 'callNumber']) {
    if (key === changed) continue;
    const cur = String(prev?.[key] ?? '').trim();
    const following = !cur || auto.has(key) || cur === suggestedNumber(key, prev, config);
    if (!following) continue;
    const sug = suggestedNumber(key, next, config);
    if (String(next[key] ?? '') !== sug) { next[key] = sug; if (sug) filled.push(key); }
    if (sug) auto.add(key); else auto.delete(key);
  }
  return filled;
}
