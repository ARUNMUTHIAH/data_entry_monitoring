// Rule checks (instant) and "AI" checks for a book record.
// Which fields exist, which are mandatory and how they are validated comes from the admin's form settings (formConfig.js).
import { isbnValid, toIsbn13, catalogueDdc } from './isbnLookup.js';
import { SCHEMES, schemeOf, classLooksRight, classNumberOf } from '../shared/classification.js';
import { checkText, replaceWord } from './spell.js';
import { isFilled as sharedIsFilled, validateValues } from '../shared/formRules.js';

export { isbnValid };

export const DDC_LABELS = {
  '004.6': 'computer networks',
  '005.1': 'Computer programming',
  '005.133': 'Specific programming languages',
  '005.43': 'Operating systems',
  '005.74': 'Databases',
  '510': 'Mathematics',
  '620.00151': 'Engineering mathematics',
  '621.381': 'Electronics',
  '621.382': 'Communications engineering',
  '621.31': 'Electrical machinery',
};

export const isFilled = sharedIsFilled;



export function suggestDdc(rec) {
  const text = `${rec.title || ''} ${rec.subtitle || ''} ${rec.keywords || ''}`.toLowerCase();
  if (/\bc\b.*(programming|program)|programming language/.test(text))
    return { number: '005.133', label: 'Specific programming languages', confidence: 'High', reason: 'Title and subject words name the C language. The ISBN lookup also returns the subject "C (Computer program language)".', alt: { number: '005.1', label: 'Computer programming' } };
  if (/database/.test(text)) return { number: '005.74', label: 'Databases', confidence: 'High', reason: 'Title and subject words describe databases.', alt: { number: '005.7', label: 'Data in computer systems' } };
  if (/operating system/.test(text)) return { number: '005.43', label: 'Operating systems', confidence: 'High', reason: 'Title names operating systems.', alt: { number: '005.4', label: 'Systems programming' } };
  if (/algorithm/.test(text)) return { number: '005.1', label: 'Computer programming', confidence: 'High', reason: 'Algorithms for computer programs.', alt: { number: '518.1', label: 'Numerical algorithms' } };
  if (/error.?correct|coding theory|channel coding|digital communication|telecommunication|communications? (engineering|theory|systems)|signal processing|data transmission|modulation/.test(text))
    return { number: '621.382', label: 'Communications engineering', confidence: 'Medium', reason: 'Title or subjects name communications engineering (coding, transmission, telecommunication).', alt: { number: '004.6', label: 'Computer networks' } };
  if (/computer network|networking|internet|tcp\/ip|\blan\b|\bwan\b|network/.test(text)) return { number: '004.6', label: 'Computer networks', confidence: 'Medium', reason: 'Title or subjects name computer networks.', alt: { number: '621.382', label: 'Communications engineering' } };
  if (/electronic/.test(text)) return { number: '621.381', label: 'Electronics', confidence: 'High', reason: 'Electronics for engineers.', alt: { number: '537.5', label: 'Electronics (physics)' } };
  if (/engineering mathematics|mathematics for engineers/.test(text)) return { number: '620.00151', label: 'Engineering mathematics', confidence: 'Medium', reason: 'Mathematics written for engineers.', alt: { number: '510', label: 'Mathematics' } };
  return null;
}

/** Validation set by the admin: mandatory, length, number range, date, pattern, list options. Problems here block saving. */
export const validateFields = validateValues;

/**
 * Runs every check on a record.
 * existing: saved records ({ acc, isbn, title, author, edition, draft }) used for duplicate detection.
 * opts: { config, ignore: [words], selfKeys: [ids of this record and the copies saved with it], extraWords: Set }
 */
export function runChecks(rec, existing = [], enabled = {}, opts = {}) {
  const config = opts.config;
  const on = (k) => enabled[k] !== false;
  const fieldsByKey = Object.fromEntries(config.fields.map((x) => [x.key, x]));
  const shown = (k) => fieldsByKey[k] && (fieldsByKey[k].visible || fieldsByKey[k].auto);
  const label = (k) => fieldsByKey[k]?.label || k;
  const field = {};
  const checks = [];
  const spelling = [];

  // Admin validation (mandatory, format). These block saving.
  const errors = validateFields(rec, config, enabled);
  // ISBN shape: only digits (X may end a 10-digit ISBN), and 10 or 13 of them. A wrong shape blocks saving;
  // a wrong check digit (below) is only flagged, so a book with a misprinted ISBN can still be entered.
  if (shown('isbn') && isFilled(rec.isbn) && !errors.isbn) {
    const v = String(rec.isbn).trim().toUpperCase();
    const digits = v.replace(/[^0-9]/g, '').length;
    if (/[^0-9X]/.test(v) || (v.includes('X') && !/^\d{9}X$/.test(v))) {
      errors.isbn = `${label('isbn')} can have only digits (an X may be the last character of a 10-digit ISBN). Check what was typed: "${v.slice(0, 20)}".`;
    } else if (v.length !== 10 && v.length !== 13) {
      errors.isbn = `${label('isbn')} must have 10 or 13 digits. ${digits} ${digits === 1 ? 'digit was' : 'digits were'} typed.`;
    }
  }
  for (const [k, text] of Object.entries(errors)) field[k] = { tone: 'red', text, block: true };
  const missing = Object.keys(errors).filter((k) => !isFilled(rec[k]));
  const invalid = Object.keys(errors).filter((k) => isFilled(rec[k]));
  if (missing.length) checks.push({ kind: 'Rule', tone: 'red', field: missing[0], bold: 'Mandatory', text: ` field${missing.length > 1 ? 's' : ''} empty: ${missing.map(label).join(', ')}.`, block: true });
  if (invalid.length) checks.push({ kind: 'Rule', tone: 'red', field: invalid[0], bold: 'Format', text: `: ${invalid.map((k) => errors[k]).join(' ')}`, block: true });
  const free = (k) => !field[k];

  // ISBN check digit (rule)
  if (on('isbn') && shown('isbn') && isFilled(rec.isbn) && free('isbn')) {
    if (!isbnValid(rec.isbn)) {
      field.isbn = { tone: 'red', text: 'Check digit fails. Scan the barcode.' };
      checks.push({ kind: 'Rule', tone: 'red', field: 'isbn', bold: 'ISBN', text: 'fails its check digit. One digit was mistyped.' });
    } else {
      field.isbn = { tone: 'green', text: 'Check digit is correct' };
    }
  }

  // Spelling (dictionary) on every field the admin marked "spell check"
  if (on('spell')) {
    const ignore = new Set((opts.ignore || []).map((w) => String(w).toLowerCase()));
    for (const fd of config.fields) {
      if (!fd.spellcheck || !fd.visible || !isFilled(rec[fd.key])) continue;
      const found = checkText(rec[fd.key], opts.extraWords, ignore);
      if (!found.length) continue;
      let fixAll = String(rec[fd.key]);
      for (const m of found) if (m.suggestions[0]) fixAll = replaceWord(fixAll, m.word, m.suggestions[0]);
      const items = found.map((m) => ({
        ...m,
        fixes: m.suggestions.map((sug) => ({ label: sug, field: fd.key, value: replaceWord(rec[fd.key], m.word, sug) })),
      }));
      spelling.push({ field: fd.key, label: fd.label, words: items, fixAll: fixAll !== String(rec[fd.key]) ? { field: fd.key, value: fixAll } : null });
      if (free(fd.key)) field[fd.key] = { tone: 'amber', text: found.length === 1 ? `"${found[0].word}" looks misspelt` : `${found.length} words look misspelt` };
      checks.push({
        kind: 'AI', tone: 'amber', field: fd.key, bold: fd.label, spelling: true,
        text: `: ${found.map((m) => (m.suggestions[0] ? `"${m.word}" should be "${m.suggestions[0]}"` : `"${m.word}" is not in the dictionary`)).join(', ')}.`,
        fix: fixAll !== String(rec[fd.key]) ? { field: fd.key, value: fixAll } : null,
      });
    }
  }

  // Author format: surname first, with a comma. The name itself is taken as the operator typed it.
  if (shown('author') && isFilled(rec.author) && free('author') && !String(rec.author).includes(',')) {
    field.author = { tone: 'amber', text: 'Surname first, with a comma' };
    checks.push({ kind: 'Rule', tone: 'amber', field: 'author', bold: 'Author', text: 'should be surname first, for example "Kernighan, Brian W."' });
  }
  // Publisher: taken as the operator typed it. It is not compared with any list.

  // Year format
  if (shown('year') && isFilled(rec.year) && free('year')) {
    const y = Number(rec.year);
    if (!/^\d{4}$/.test(String(rec.year).trim()) || y < 1500 || y > new Date().getFullYear() + 1) {
      field.year = { tone: 'red', text: 'Use a 4-digit year' };
      checks.push({ kind: 'Rule', tone: 'red', field: 'year', bold: 'Year', text: 'is not a valid 4-digit year.' });
    } else field.year = { tone: 'green', text: '' };
  }

  // DDC suggestion. A number from the catalogue record for this ISBN (set by a cataloguer) comes first;
  // the keyword rule is only a fallback and is shown as the alternative.
  const scheme = schemeOf(rec, config);
  // The class number in the chosen scheme. A drop-down such as "Department" gives the number the admin set for the
  // chosen option; an option with no number (just a name) is not checked as a class number.
  const ddcField = config?.fields?.find((f) => f.key === 'ddc');
  const cls = classNumberOf(rec, config);
  const clsIsNumber = ddcField?.type !== 'select' || !!ddcField.classCodes?.[String(rec.ddc ?? '').trim()]?.[scheme];
  const clsShown = cls !== String(rec.ddc ?? '').trim() ? `${rec.ddc} (${cls})` : cls;
  // The class number should look like the chosen scheme (a soft check; a reviewer decides)
  if (shown('ddc') && isFilled(rec.ddc) && free('ddc') && clsIsNumber && !classLooksRight(scheme, cls)) {
    field.ddc = { tone: 'amber', text: `Does not look like ${scheme}, e.g. ${SCHEMES[scheme].example}` };
    checks.push({ kind: 'Rule', tone: 'amber', field: 'ddc', bold: 'Class number', text: ` "${clsShown}" does not look like ${scheme === 'LCC' ? 'an' : 'a'} ${scheme} number (for example ${SCHEMES[scheme].example}).` });
  }
  let suggestion = null;
  if (on('ddc') && shown('ddc') && scheme === 'DDC') {
    const rule = suggestDdc(rec);
    const cat = isFilled(rec.isbn) ? catalogueDdc(rec.isbn) : null;
    suggestion = cat
      ? {
        number: cat.ddc, label: DDC_LABELS[cat.ddc] || 'Class number from the catalogue record', confidence: 'Catalogue', source: 'catalogue',
        reason: `The ${cat.source} record for this ISBN gives ${cat.ddc}. Check it against the book's contents.`,
        alt: rule && rule.number !== cat.ddc ? { number: rule.number, label: `${rule.label} (keyword rule)` } : null,
      }
      : rule && { ...rule, source: 'rule' };
  }
  const ddcDiffers = suggestion && isFilled(rec.ddc) && clsIsNumber && cls !== suggestion.number;
  if (ddcDiffers && free('ddc')) {
    const from = suggestion.source === 'catalogue' ? 'Catalogue record gives' : 'AI suggests';
    field.ddc = { tone: 'amber', text: `${from} ${suggestion.number}` };
    checks.push({ kind: suggestion.source === 'catalogue' ? 'Rule' : 'AI', tone: 'amber', field: 'ddc', bold: 'DDC', text: ` ${clsShown} differs from ${suggestion.source === 'catalogue' ? 'the catalogue record' : 'the suggestion'} ${suggestion.number}.` });
  }

  // Duplicate (rule). Copies saved together in one batch, and the record itself, are not duplicates.
  if (on('dup') && (isFilled(rec.isbn) || isFilled(rec.title))) {
    const self = new Set((opts.selfKeys || []).map(String));
    const i13 = isFilled(rec.isbn) ? toIsbn13(rec.isbn) : '';
    const norm = (v) => String(v || '').trim().toLowerCase();
    const sameTitleAuthorEdition = (r) => r.author && norm(r.title) === norm(rec.title) && norm(r.author) === norm(rec.author) && norm(r.edition) === norm(rec.edition);
    const dup = existing.find((r) => !r.draft && !self.has(String(r.key ?? r.acc)) && ((i13 && toIsbn13(r.isbn) === i13) || sameTitleAuthorEdition(r)));
    if (dup) checks.push({ kind: 'Rule', tone: 'amber', field: 'isbn', bold: 'Possible duplicate', text: `: accession ${dup.acc} has the same title or ISBN. Fine if this is another copy.` });
    else checks.push({ kind: 'Rule', tone: 'green', text: 'Not a duplicate. No record with this title or ISBN.' });
  }

  const visible = config.fields.filter((x) => x.visible && x.auto !== 'quantity');
  const filled = visible.filter((x) => isFilled(rec[x.key])).length;
  // Flags send a saved record to review. Empty or badly formatted fields block saving instead, so they are not counted here.
  const flags = checks.filter((c) => c.tone !== 'green' && !c.block).length;
  let ddcNote = null;
  if (ddcDiffers) {
    const lbl = DDC_LABELS[cls];
    ddcNote = `You entered ${clsShown}${lbl ? `, which is ${lbl}` : ''}. If you save it, a librarian will decide.`;
  }
  return { field, checks, spelling, errors, blocked: Object.keys(errors).length > 0, suggestion, ddcNote, flags, filled, total: visible.length };
}

