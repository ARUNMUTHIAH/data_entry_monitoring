// Field layout of the operator's "New book record" screen.
// The admin changes it in Settings > New record form. It is saved in MySQL (table form_config).
import { loadFormConfig, saveFormConfig, ensureCustomColumns } from './db.js';
import { validateConfig } from '../shared/formRules.js';
import { ACCESSION_DEFAULTS, accessionSettings } from '../shared/accession.js';
import { PANEL_DEFAULTS, PANEL_LIMITS, panelSettings } from '../shared/panels.js';
import { cleanClassCodes } from '../shared/classification.js';

export { validateConfig };

export const FIELD_TYPES = ['text', 'number', 'textarea', 'select', 'date', 'checkbox']; // checkbox = tick box, value '1' ticked / '0' not

export const LANGUAGES = ['English', 'Hindi', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Marathi', 'Bengali', 'Gujarati', 'Punjabi', 'Urdu', 'Sanskrit', 'French', 'German', 'Other'];

// Built-in fields. `auto` fields are filled by the system. `lock` lists properties the admin cannot change.
const f = (key, label, section, extra = {}) => ({
  key, label, section, type: 'text', width: 1, visible: true, required: false, readOnly: false,
  defaultValue: '', placeholder: '', help: '', options: [], minLength: null, maxLength: null, min: null, max: null,
  pattern: '', patternMessage: '', spellcheck: false, mono: false, builtin: true, auto: null, lock: [], showIf: '', ...extra,
});

export const DEFAULT_SECTIONS = ['Identification', 'Book details', 'Classification', 'Purchase', 'Physical copy'];

export const DEFAULT_FIELDS = [
  f('accession', 'Accession number', 'Identification', { auto: 'accession', required: true, readOnly: true, mono: true, help: '', lock: ['visible', 'readOnly', 'type', 'defaultValue'] }),
  f('rfid', 'RFID tag ID', 'Identification', { auto: 'rfid', required: true, readOnly: true, mono: true, lock: ['readOnly', 'type', 'defaultValue'] }),
  f('isbn', 'ISBN', 'Identification', { required: true, mono: true, help: 'Scan or type. Book details are looked up from the ISBN.', lock: ['type', 'readOnly'] }),
  f('language', 'Language', 'Identification', { type: 'select', required: true, options: LANGUAGES, defaultValue: 'English', allowTypes: ['select', 'text'] }),
  f('quantity', 'Quantity (copies)', 'Identification', { auto: 'quantity', required: true, type: 'number', defaultValue: '1', min: 1, max: 50, help: 'Each copy gets the next accession number.', lock: ['type', 'readOnly'] }),

  f('title', 'Title', 'Book details', { width: 2, required: true, spellcheck: true, lock: ['type'] }),
  f('subtitle', 'Subtitle', 'Book details', { spellcheck: true }),
  f('edition', 'Edition', 'Book details', { required: true, placeholder: 'e.g. 2nd' }),
  f('author', 'Author, surname first', 'Book details', { required: true, placeholder: 'Kernighan, Brian W.', lock: ['type'] }),
  f('otherAuthors', 'Other authors', 'Book details', { placeholder: 'Separate with ;' }),
  f('publisher', 'Publisher', 'Book details', { required: true, lock: ['type'] }),
  f('place', 'Place of publication', 'Book details', { required: true }),
  f('year', 'Year', 'Book details', { required: true, placeholder: 'YYYY', lock: ['type'] }),
  f('pages', 'Pages', 'Book details', { required: true, placeholder: 'x, 272' }),
  f('series', 'Series', 'Book details', { spellcheck: true }),
  f('price', 'Price', 'Book details', { required: true, placeholder: '₹ 425' }),

  f('keywords', 'Subject keywords', 'Classification', { width: 2, required: true, spellcheck: true, placeholder: 'Separate with ;' }),
  f('classScheme', 'Classification scheme', 'Classification', { type: 'select', required: true, options: ['DDC', 'LCC', 'UDC', 'CC'], defaultValue: 'DDC', help: 'The class number box follows this choice.', lock: ['type', 'options'] }),
  f('ddc', 'DDC class number', 'Classification', { required: true, mono: true, lock: ['type'] }),
  f('bookNumber', 'Book number', 'Classification', { auto: 'bookNumber', manual: true, readOnly: false, required: true, help: 'Filled from the author. You can change it.', style: 'surname3', lock: ['readOnly', 'type', 'defaultValue'] }),
  f('callNumber', 'Call number', 'Classification', { auto: 'callNumber', manual: true, readOnly: false, required: true, help: 'Filled from the class number and book number. You can change it.', lock: ['readOnly', 'type', 'defaultValue'] }),

  f('supplier', 'Supplier and bill number', 'Purchase', { width: 2, required: true }),

  // Physical copy: tick boxes (default "not ticked", changeable in Settings) and the CD number, shown only for a book with a CD
  f('cd', 'Comes with a CD', 'Physical copy', { type: 'checkbox', defaultValue: '0', help: 'Tick when a CD or DVD comes with the book.', lock: ['type'] }),
  f('cdNumber', 'CD number', 'Physical copy', { required: true, mono: true, showIf: 'cd', placeholder: 'Number on the CD', lock: ['type'] }),
  f('damaged', 'Damaged', 'Physical copy', { type: 'checkbox', defaultValue: '0', help: 'Torn, water damaged or pages missing.', lock: ['type'] }),
  f('withdrawn', 'Withdrawn', 'Physical copy', { type: 'checkbox', defaultValue: '0', help: 'Taken out of the collection.', lock: ['type'] }),
];

// Bump when the built-in mandatory settings change, so forms saved earlier get the new defaults once (see initFormConfig)
const DEFAULTS_VERSION = 2;

// Which types the admin may give a built-in field. System fields (auto), ISBN, the classification scheme and the
// tick boxes keep their type: the app depends on them. Every other built-in field can change type in Settings.
const GENERAL_TYPES = ['text', 'textarea', 'number', 'select', 'date'];
const TYPE_CHOICES = {
  isbn: ['text'], classScheme: ['select'], ddc: ['text', 'select'], cdNumber: ['text', 'number'],
  title: ['text', 'textarea', 'select'], author: ['text', 'select'], publisher: ['text', 'select'],
};
for (const d of DEFAULT_FIELDS) {
  if (d.auto || d.type === 'checkbox') continue;
  d.allowTypes = TYPE_CHOICES[d.key] || GENERAL_TYPES;
  if (d.allowTypes.length > 1) d.lock = d.lock.filter((x) => x !== 'type');
}

export const defaultConfig = () => ({
  version: 1,
  defaultsVersion: DEFAULTS_VERSION,
  sections: [...DEFAULT_SECTIONS],
  fields: DEFAULT_FIELDS.map((x) => ({ ...x, options: [...x.options], lock: [...x.lock] })),
  maxQuantity: 50,
  accession: { ...ACCESSION_DEFAULTS },
  panels: structuredClone(PANEL_DEFAULTS),
  isbnLookup: true,
  spellWords: [],
  updatedAt: null,
  updatedBy: null,
});

const str = (v, max = 200) => String(v ?? '').slice(0, max);
const numOrNull = (v) => (v === '' || v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));

function cleanPanels(input) {
  const p = panelSettings(input);
  const txt = (v, max) => str(v, max).trim();
  return {
    scan: { visible: p.scan.visible !== false, title: txt(p.scan.title, PANEL_LIMITS.title), help: txt(p.scan.help, PANEL_LIMITS.help), button: txt(p.scan.button, PANEL_LIMITS.button) },
    rfid: { visible: p.rfid.visible !== false, title: txt(p.rfid.title, PANEL_LIMITS.title), help: txt(p.rfid.help, PANEL_LIMITS.help) },
  };
}

function cleanAccession(a) {
  const s = accessionSettings({ accession: a || {} });
  return {
    mode: s.mode === 'manual' ? 'manual' : 'auto',
    prefix: str(s.prefix, 20).replace(/\s/g, ''),
    suffix: str(s.suffix, 20).replace(/\s/g, ''),
    digits: Math.min(12, Math.max(1, Math.round(Number(s.digits) || 6))),
  };
}

/** Cleans a config sent by the admin. Throws an Error with a readable message when it is not valid. */
export function sanitizeConfig(input, current = defaultConfig()) {
  if (!input || typeof input !== 'object') throw new Error('No form settings were sent.');
  const sections = [...new Set((Array.isArray(input.sections) ? input.sections : []).map((s) => str(s, 60).trim()).filter(Boolean))];
  if (!sections.length) throw new Error('Keep at least one section.');

  const byKey = Object.fromEntries(DEFAULT_FIELDS.map((d) => [d.key, d]));
  const seen = new Set();
  const fields = [];
  for (const raw of Array.isArray(input.fields) ? input.fields : []) {
    const key = str(raw.key, 40).trim();
    if (!key || seen.has(key)) continue;
    const base = byKey[key];
    if (!base && !/^c_[a-zA-Z0-9_]{1,36}$/.test(key)) throw new Error(`Field key "${key}" is not valid.`);
    seen.add(key);

    const label = str(raw.label, 80).trim() || base?.label;
    if (!label) throw new Error('Every field needs a label.');
    let type = FIELD_TYPES.includes(raw.type) ? raw.type : 'text';
    const options = [...new Set((Array.isArray(raw.options) ? raw.options : []).map((o) => str(o, 80).trim()).filter(Boolean))];
    if (type === 'select' && !options.length) throw new Error(`"${label}" is a drop-down list. Add at least one option.`);
    const pattern = str(raw.pattern, 200);
    if (pattern) { try { new RegExp(pattern); } catch { throw new Error(`The validation pattern for "${label}" is not valid.`); } }

    const out = {
      key, label,
      section: sections.includes(raw.section) ? raw.section : sections[0],
      type,
      width: Math.min(4, Math.max(1, Math.round(Number(raw.width) || 1))),
      visible: raw.visible !== false,
      required: !!raw.required,
      readOnly: !!raw.readOnly,
      defaultValue: str(raw.defaultValue, 200),
      placeholder: str(raw.placeholder, 120),
      help: str(raw.help, 240),
      options,
      minLength: numOrNull(raw.minLength), maxLength: numOrNull(raw.maxLength),
      min: numOrNull(raw.min), max: numOrNull(raw.max),
      pattern, patternMessage: str(raw.patternMessage, 160),
      spellcheck: !!raw.spellcheck && ['text', 'textarea'].includes(type),
      // Drop-down: operators may add a new option from the New record form (e.g. a new library)
      allowAdd: !!raw.allowAdd && type === 'select' && !['classScheme', 'ddc'].includes(key),
      showIf: str(raw.showIf ?? base?.showIf ?? '', 40),
      mono: !!raw.mono,
      builtin: !!base,
      auto: base?.auto || null,
      lock: base ? [...base.lock] : [],
    };
    if (base) {
      if (base.allowTypes) { out.allowTypes = base.allowTypes; if (!base.allowTypes.includes(out.type)) out.type = base.type; }
      // Locked properties always keep the built-in value
      for (const p of base.lock) out[p] = base[p];
      if (out.type === 'select' && !out.options.length) out.options = [...base.options];
    }
    // The old accession help text said numbers are always given by the system, which is wrong in manual mode
    if (key === 'accession' && out.help === 'Next number in the register. Given by the system.') out.help = '';
    // A required field that the operator cannot see or fill would block every save
    if (!out.visible) out.required = false; // a hidden field (system ones too) is never mandatory
    // Book number / call number: filled by the system and editable by the operator (see followNumbers)
    if (base?.auto === 'bookNumber' || base?.auto === 'callNumber') {
      out.manual = true;
      out.readOnly = false;
      // Old help texts that described "typed only" or "system only"
      if (['DDC number and book number.', 'Type the call number from the book.', 'First three letters of the author surname.'].includes(out.help)) out.help = base.help;
    }
    // Book number style: first three letters of the surname (default), or a Cutter number. Same for every scheme.
    if (base?.auto === 'bookNumber') out.style = raw.style === 'cutter' ? 'cutter' : 'surname3';
    // Class number drop-down (e.g. Department): a number per scheme for each option, used in the call number
    if (key === 'ddc' && out.type === 'select') out.classCodes = cleanClassCodes(raw.classCodes, out.options);
    if (out.type !== 'select' || ['classScheme', 'ddc'].includes(key)) out.allowAdd = false;
    if (out.type === 'checkbox') { out.defaultValue = out.defaultValue === '1' ? '1' : '0'; out.placeholder = ''; out.pattern = ''; out.minLength = null; out.maxLength = null; }
    if (out.readOnly && !out.auto && !out.defaultValue) out.required = false;
    fields.push(out);
  }
  // Built-in fields cannot be deleted, only hidden
  for (const d of DEFAULT_FIELDS) {
    if (seen.has(d.key)) continue;
    if (!sections.includes(d.section)) sections.push(d.section);
    const add = { ...d, options: [...d.options], lock: [...d.lock] };
    const before = d.key === 'classScheme' ? fields.findIndex((x) => x.key === 'ddc') : -1;
    if (before >= 0) fields.splice(before, 0, add); else fields.push(add);
  }
  // "Show only when" must point to another tick box on the form
  for (const fd of fields) {
    if (fd.showIf && !fields.some((x) => x.key === fd.showIf && x.key !== fd.key && x.type === 'checkbox')) fd.showIf = '';
  }

  const maxQuantity = Math.min(500, Math.max(1, Math.round(Number(input.maxQuantity) || 50)));
  const q = fields.find((x) => x.key === 'quantity');
  q.min = 1; q.max = Math.min(maxQuantity, q.max || maxQuantity);

  return {
    version: (current.version || 0) + 1,
    defaultsVersion: Math.max(Number(input.defaultsVersion) || 1, Number(current.defaultsVersion) || 1),
    sections, fields, maxQuantity,
    accession: cleanAccession(input.accession),
    panels: cleanPanels(input),
    isbnLookup: input.isbnLookup !== false,
    spellWords: [...new Set((Array.isArray(input.spellWords) ? input.spellWords : []).map((w) => str(w, 60).trim()).filter((w) => /^[\p{L}'’-]+$/u.test(w)))].slice(0, 2000),
    updatedAt: new Date().toISOString(),
    updatedBy: null,
  };
}

let config = defaultConfig();

/** Loads the saved form settings from the database (call once after initDb). */
export async function initFormConfig() {
  const saved = await loadFormConfig();
  if (saved) {
    config = { ...sanitizeConfig(saved, { version: (saved.version || 1) - 1 }), updatedAt: saved.updatedAt, updatedBy: saved.updatedBy };
    // One-time upgrade: RFID tag and Quantity used to be locked to "not mandatory", so a form saved before
    // could not have chosen otherwise. Give them the new default (mandatory) once; later admin choices are kept.
    if ((Number(saved.defaultsVersion) || 1) < 2) {
      for (const fd of config.fields) if (fd.key === 'rfid' || fd.key === 'quantity') fd.required = true;
      config.defaultsVersion = DEFAULTS_VERSION;
      await saveFormConfig(config);
    }
  } else {
    await saveFormConfig(config);
  }
  // Fields added before this version (or while a column could not be added) get their column now
  // (values are still kept in custom_fields if this fails, so the server starts anyway)
  try { await ensureCustomColumns(config.fields.map((f) => f.key)); } catch (e) { console.error('Could not add columns for new form fields:', e.message); }
  return config;
}

export const getConfig = () => config;

export async function saveConfig(next, by) {
  const updated = { ...next, updatedBy: by || null };
  await saveFormConfig(updated);
  config = updated;
  return config;
}

export function resetConfig(by) {
  return saveConfig({ ...defaultConfig(), version: (config.version || 0) + 1, updatedAt: new Date().toISOString() }, by);
}

/**
 * An operator adds a new option to a drop-down the admin opened for it ("Operators can add a new option").
 * Returns { config, option } (the option as listed: an existing one when only capitals or spaces differ).
 */
export async function addFieldOption(key, value, by) {
  const fd = config.fields.find((x) => x.key === key);
  if (!fd || fd.type !== 'select' || !fd.visible) throw Object.assign(new Error('That field is not a drop-down on the form.'), { status: 400 });
  if (!fd.allowAdd) throw Object.assign(new Error(`New options cannot be added to ${fd.label}. Ask the admin to add it in Settings > New record form.`), { status: 400 });
  const v = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!v) throw Object.assign(new Error(`Type the new ${fd.label.toLowerCase()}.`), { status: 400 });
  if (v.length > 80) throw Object.assign(new Error('A new option can have at most 80 characters.'), { status: 400 });
  if (!/^[\p{L}\p{N}][\p{L}\p{N} .,'&()/-]*$/u.test(v)) throw Object.assign(new Error("Use letters, digits, spaces and . , ' & ( ) / - only, starting with a letter or digit."), { status: 400 });
  const same = fd.options.find((o) => o.trim().toLowerCase() === v.toLowerCase());
  if (same) return { config, option: same, existed: true };
  if (fd.options.length >= 500) throw Object.assign(new Error(`${fd.label} already has 500 options. Ask the admin to tidy the list.`), { status: 400 });
  const next = { ...config, version: (config.version || 0) + 1, updatedAt: new Date().toISOString(), fields: config.fields.map((x) => (x.key === key ? { ...x, options: [...x.options, v] } : x)) };
  await saveConfig(next, by);
  return { config, option: v, existed: false };
}
