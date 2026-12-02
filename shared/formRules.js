// Validation rules for the "New book record" form. Shared by the server and the React app,
// so the admin sees exactly the same messages in Settings that the server enforces on save.
//
//   validateConfig(config)          problems in the admin's form settings (Settings > New record form)
//   validateValues(record, config)  problems in one book record typed by an operator

import { accessionSettings, validateAccessionSettings } from './accession.js';
import { validatePanels } from './panels.js';

export const LIMITS = {
  label: 80,
  section: 60,
  option: 80,
  defaultValue: 200,
  placeholder: 120,
  help: 240,
  patternMessage: 160,
  text: 1000, // longest value any text field can hold
  maxQuantity: 500,
};

export const isFilled = (v) => v !== undefined && v !== null && String(v).trim() !== '' && String(v).trim() !== '—';

/** System fields: what "Mandatory" means for each, shown in Settings. */
export const SYSTEM_REQUIRED = {
  accession: { hint: 'When mandatory, every record must have an accession number. When optional, the operator can tick "None yet" and add the number later with Edit.' },
  rfid: { hint: 'When mandatory, a record cannot be saved until its RFID tag has been read.' },
  quantity: { hint: 'When mandatory, the operator must enter how many copies to save.' },
  bookNumber: { hint: 'When mandatory, the record cannot be saved until the author is filled in, because the book number is made from it.' },
  callNumber: { hint: 'When mandatory, the record cannot be saved until it is filled: it fills in by itself from the class number and author, or the operator types it.' },
};

const isInt = (n) => Number.isInteger(n);
const isNum = (v) => v !== '' && v !== null && v !== undefined && !Number.isNaN(Number(v));
/** A real calendar date in YYYY-MM-DD form (what <input type="date"> produces). */
export function isIsoDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || '').trim());
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}
export function compilePattern(p) {
  if (!p) return null;
  try { return new RegExp(`^(?:${p})$`); } catch { return false; }
}

/**
 * Checks the admin's form settings.
 * Returns a list of { key, prop, message }. key is the field key (null for form-wide problems),
 * prop names the setting at fault (label, options, min, ...) so the screen can show the message next to it.
 */
export function validateConfig(cfg) {
  const out = [];
  const add = (key, prop, message) => out.push({ key, prop, message });

  // Sections
  const sections = Array.isArray(cfg?.sections) ? cfg.sections : [];
  if (!sections.length) add(null, 'sections', 'Keep at least one section.');
  const seenSec = new Set();
  for (const s of sections) {
    const name = String(s ?? '').trim();
    if (!name) { add(null, 'sections', 'A section has no name.'); continue; }
    if (name.length > LIMITS.section) add(null, 'sections', `Section "${name.slice(0, 20)}…" is longer than ${LIMITS.section} characters.`);
    if (seenSec.has(name.toLowerCase())) add(null, 'sections', `Two sections are called "${name}".`);
    seenSec.add(name.toLowerCase());
  }

  // Accession number format
  for (const p of validateAccessionSettings(accessionSettings(cfg))) add('accession', p.prop, p.message);

  // Boxes above the form
  for (const p of validatePanels(cfg)) add(null, p.prop, p.message);

  // Form options
  const mq = Number(cfg?.maxQuantity);
  if (!isInt(mq) || mq < 1 || mq > LIMITS.maxQuantity) add(null, 'maxQuantity', `"Most copies in one save" must be a whole number from 1 to ${LIMITS.maxQuantity}.`);

  // Fields
  const fields = Array.isArray(cfg?.fields) ? cfg.fields : [];
  const seenKey = new Set();
  const seenLabel = new Map();
  for (const f of fields) {
    const key = f.key;
    const label = String(f.label ?? '').trim();
    const name = label || key;

    if (seenKey.has(key)) add(key, 'key', `Two fields use the key "${key}".`);
    seenKey.add(key);
    if (!f.builtin && !/^c_[a-zA-Z0-9_]{1,36}$/.test(key)) add(key, 'key', `Field key "${key}" is not valid.`);

    if (!label) add(key, 'label', 'Give the field a label.');
    else if (label.length > LIMITS.label) add(key, 'label', `The label can have at most ${LIMITS.label} characters.`);
    else if (seenLabel.has(label.toLowerCase())) add(key, 'label', `Another field is already called "${label}". Operators could not tell them apart.`);
    if (label) seenLabel.set(label.toLowerCase(), key);

    if (!sections.includes(f.section)) add(key, 'section', `${name}: pick a section.`);
    if (!isInt(Number(f.width)) || f.width < 1 || f.width > 4) add(key, 'width', `${name}: width must be 1 to 4.`);

    for (const [prop, max] of [['placeholder', LIMITS.placeholder], ['help', LIMITS.help], ['patternMessage', LIMITS.patternMessage], ['defaultValue', LIMITS.defaultValue]]) {
      if (String(f[prop] ?? '').length > max) add(key, prop, `${name}: ${prop === 'defaultValue' ? 'default value' : prop === 'patternMessage' ? 'pattern message' : prop === 'help' ? 'help text' : prop} can have at most ${max} characters.`);
    }

    // The rules below are for fields the operator types into
    if (f.auto) {
      if (f.key === 'accession' && f.required && f.visible === false) add(key, 'visible', 'Accession number is mandatory but hidden. Show it, or turn off Mandatory.');
      continue;
    }

    const dv = String(f.defaultValue ?? '');
    if (f.required && f.readOnly && !isFilled(dv)) add(key, 'defaultValue', `${name} is mandatory and read-only, so the operator cannot fill it. Give it a default value, or turn off Read-only.`);
    if (f.required && f.visible === false) add(key, 'visible', `${name} is mandatory but hidden. Show it, or turn off Mandatory.`);

    if (f.type === 'select') {
      const opts = (f.options || []).map((o) => String(o).trim());
      if (!opts.filter(Boolean).length) add(key, 'options', `${name} is a drop-down list. Add at least one option.`);
      const low = opts.map((o) => o.toLowerCase());
      const dup = low.find((o, i) => o && low.indexOf(o) !== i);
      if (dup) add(key, 'options', `${name}: the option "${opts[low.indexOf(dup)]}" is listed twice.`);
      const long = opts.find((o) => o.length > LIMITS.option);
      if (long) add(key, 'options', `${name}: each option can have at most ${LIMITS.option} characters.`);
      if (isFilled(dv) && !opts.includes(dv.trim())) add(key, 'defaultValue', `${name}: the default value must be one of the options.`);
      continue;
    }

    if (f.type === 'number') {
      const lo = f.min; const hi = f.max;
      if (lo !== null && lo !== undefined && !isNum(lo)) add(key, 'min', `${name}: the lowest value must be a number.`);
      if (hi !== null && hi !== undefined && !isNum(hi)) add(key, 'max', `${name}: the highest value must be a number.`);
      if (isNum(lo) && isNum(hi) && Number(lo) > Number(hi)) add(key, 'max', `${name}: the highest value must not be below the lowest value.`);
      if (isFilled(dv)) {
        if (!isNum(dv)) add(key, 'defaultValue', `${name}: the default value must be a number.`);
        else if ((isNum(lo) && Number(dv) < Number(lo)) || (isNum(hi) && Number(dv) > Number(hi))) add(key, 'defaultValue', `${name}: the default value is outside the allowed range.`);
      }
      continue;
    }

    if (f.showIf && !fields.some((x) => x.key === f.showIf && x.key !== key && x.type === 'checkbox')) add(key, 'showIf', `${name}: "Show only when" must be another tick box on the form.`);
    if (f.type === 'checkbox') {
      if (isFilled(dv) && !['0', '1'].includes(dv)) add(key, 'defaultValue', `${name}: a tick box starts either ticked or not ticked.`);
      continue;
    }

    if (f.type === 'date') {
      if (isFilled(dv) && !isIsoDate(dv)) add(key, 'defaultValue', `${name}: the default value is not a valid date.`);
      continue;
    }

    // text and long text
    const mn = f.minLength; const mx = f.maxLength;
    const okLen = (v) => v === null || v === undefined || v === '' || (isInt(Number(v)) && Number(v) >= 0);
    if (!okLen(mn)) add(key, 'minLength', `${name}: "fewest characters" must be a whole number, 0 or more.`);
    if (!okLen(mx)) add(key, 'maxLength', `${name}: "most characters" must be a whole number, 0 or more.`);
    if (isNum(mx) && Number(mx) > LIMITS.text) add(key, 'maxLength', `${name}: "most characters" can be at most ${LIMITS.text}.`);
    if (isNum(mx) && Number(mx) === 0) add(key, 'maxLength', `${name}: "most characters" of 0 would block every value. Leave it empty for no limit.`);
    if (isNum(mn) && isNum(mx) && Number(mx) > 0 && Number(mn) > Number(mx)) add(key, 'maxLength', `${name}: "most characters" must not be below "fewest characters".`);
    const re = compilePattern(f.pattern);
    if (re === false) add(key, 'pattern', `${name}: the pattern is not a valid regular expression.`);
    if (isFilled(dv)) {
      if (isNum(mx) && Number(mx) > 0 && dv.length > Number(mx)) add(key, 'defaultValue', `${name}: the default value is longer than "most characters".`);
      if (isNum(mn) && dv.length < Number(mn)) add(key, 'defaultValue', `${name}: the default value is shorter than "fewest characters".`);
      if (re && !re.test(dv)) add(key, 'defaultValue', `${name}: the default value does not match the pattern.`);
    }
  }
  return out;
}

/**
 * Checks one record against the admin's form settings. Problems here block saving.
 * Returns { fieldKey: message }.
 * enabled.empty === false turns off the mandatory check (Settings > Checks).
 */
export function validateValues(rec, config, enabled = {}) {
  const errors = {};
  const enforceRequired = enabled.empty !== false;
  const byKey = Object.fromEntries(config.fields.map((x) => [x.key, x]));
  const lbl = (k) => byKey[k]?.label || k;

  for (const fd of config.fields) {
    if (!fd.visible) continue; // hidden fields are not checked
    if (fd.showIf && String(rec[fd.showIf] ?? '') !== '1') continue; // shown only when a box is ticked, and it is not
    const v = rec[fd.key];
    const val = String(v ?? '').trim();

    // System fields
    if (fd.auto) {
      if (fd.auto === 'accession' || fd.auto === 'rfid' || fd.auto === 'quantity') continue; // filled or checked when the record is saved
      if (fd.required && enforceRequired && !isFilled(v)) {
        errors[fd.key] = fd.auto === 'bookNumber'
          ? `${fd.label} is mandatory. Fill in ${lbl('author')} to make it.`
          : `${fd.label} is mandatory. Fill in ${lbl('ddc')} and ${lbl('author')} to make it.`;
      }
      continue;
    }

    if (fd.type === 'checkbox') {
      if (fd.required && enforceRequired && val !== '1') errors[fd.key] = `${fd.label} must be ticked.`;
      continue;
    }
    if (!isFilled(v)) {
      if (fd.required && enforceRequired) errors[fd.key] = `${fd.label} is mandatory.`;
      continue;
    }
    if (val.length > LIMITS.text) { errors[fd.key] = `${fd.label} can have at most ${LIMITS.text} characters.`; continue; }

    if (fd.type === 'number') {
      if (!/^-?\d+(\.\d+)?$/.test(val)) { errors[fd.key] = `${fd.label} must be a number.`; continue; }
      const n = Number(val);
      if (isNum(fd.min) && n < Number(fd.min)) { errors[fd.key] = `${fd.label} must be at least ${fd.min}.`; continue; }
      if (isNum(fd.max) && n > Number(fd.max)) { errors[fd.key] = `${fd.label} must be at most ${fd.max}.`; continue; }
      continue;
    }
    if (fd.type === 'date') {
      if (!isIsoDate(val)) errors[fd.key] = `${fd.label} must be a valid date.`;
      continue;
    }
    if (fd.type === 'select') {
      if (fd.options.length && !fd.options.includes(val)) errors[fd.key] = `Pick ${fd.label} from the list.`;
      continue;
    }
    if (fd.minLength && val.length < fd.minLength) { errors[fd.key] = `${fd.label} needs at least ${fd.minLength} characters.`; continue; }
    if (fd.maxLength && val.length > fd.maxLength) { errors[fd.key] = `${fd.label} can have at most ${fd.maxLength} characters.`; continue; }
    const re = compilePattern(fd.pattern);
    if (re && !re.test(val)) { errors[fd.key] = fd.patternMessage || `${fd.label} is not in the right format.`; continue; }
  }
  return errors;
}

/** Checks the number of copies before a save. Returns a message or null. */
export function validateQuantity(q, config) {
  const fd = config.fields.find((x) => x.auto === 'quantity');
  if (!fd?.visible) return null;
  const s = String(q ?? '').trim();
  if (!s) return fd.required ? `${fd.label} is mandatory.` : null;
  const n = Number(s);
  const max = Math.min(fd.max || config.maxQuantity, config.maxQuantity);
  if (!Number.isInteger(n) || n < 1 || n > max) return `${fd.label} must be a whole number from 1 to ${max}.`;
  return null;
}
