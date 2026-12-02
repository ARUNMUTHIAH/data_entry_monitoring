// Accession number format, shared by the server and the React app.
// Settings live in the form settings (Settings > New record form > Accession number):
//   mode    'auto'   the system gives the next number from the database counter
//           'manual' the operator types the number (the next free number is filled in as a suggestion)
//   prefix  text before the number, e.g. "LIB/"
//   suffix  text after the number, e.g. "/2026"
//   digits  the number is padded with zeros to this length (6 -> 073453)

export const ACCESSION_DEFAULTS = { mode: 'auto', prefix: '', suffix: '', digits: 6 };
export const ACCESSION_LIMITS = { prefix: 20, suffix: 20, minDigits: 1, maxDigits: 12 };

// Accession numbers are always given by the system (never typed), so two books can never get the same number.
// A 'manual' mode saved by an older version is read as 'auto'.
export const accessionSettings = (config) => ({ ...ACCESSION_DEFAULTS, ...(config?.accession || {}), mode: 'auto' });

/** 73453 -> "LIB/073453/2026" */
export function formatAccession(n, s = ACCESSION_DEFAULTS) {
  return `${s.prefix || ''}${String(n).padStart(Number(s.digits) || 1, '0')}${s.suffix || ''}`;
}

/**
 * Reads what an operator typed. Accepts the bare number ("73453") or the full form ("LIB/073453/2026").
 * Returns { number, text } where text is the normalised accession; number is null for free text
 * that is not in the register format (e.g. an old accession "R-1234"). Returns null for an empty value.
 */
export function parseAccession(raw, s = ACCESSION_DEFAULTS) {
  const t = String(raw ?? '').trim();
  if (!t) return null;
  let core = t;
  const p = s.prefix || '';
  const x = s.suffix || '';
  if (p && core.toUpperCase().startsWith(p.toUpperCase())) core = core.slice(p.length);
  if (x && core.toUpperCase().endsWith(x.toUpperCase())) core = core.slice(0, core.length - x.length);
  if (/^\d{1,12}$/.test(core)) {
    const number = Number(core);
    return { number, text: formatAccession(number, s) };
  }
  return { number: null, text: t };
}

/** The accession numbers for `count` copies starting at `n`. */
export const accessionRange = (n, count, s) => Array.from({ length: count }, (_, i) => formatAccession(n + i, s));

/** Problems in the admin's accession settings: [{ prop, message }]. */
export function validateAccessionSettings(a = {}) {
  const out = [];
  // mode is not checked: it is always 'auto' (an old saved 'manual' is ignored, see accessionSettings)
  for (const k of ['prefix', 'suffix']) {
    const v = String(a[k] ?? '');
    if (v.length > ACCESSION_LIMITS[k]) out.push({ prop: `accession.${k}`, message: `The accession ${k} can have at most ${ACCESSION_LIMITS[k]} characters.` });
    if (/\s/.test(v)) out.push({ prop: `accession.${k}`, message: `The accession ${k} cannot contain spaces.` });
  }
  const d = Number(a.digits);
  if (!Number.isInteger(d) || d < ACCESSION_LIMITS.minDigits || d > ACCESSION_LIMITS.maxDigits) {
    out.push({ prop: 'accession.digits', message: `Accession digits must be a whole number from ${ACCESSION_LIMITS.minDigits} to ${ACCESSION_LIMITS.maxDigits}.` });
  }
  if (/\d$/.test(String(a.prefix || ''))) out.push({ prop: 'accession.prefix', message: 'End the prefix with a letter or a sign such as / or -, so the number can be read back.' });
  if (/^\d/.test(String(a.suffix || ''))) out.push({ prop: 'accession.suffix', message: 'Start the suffix with a letter or a sign such as / or -, so the number can be read back.' });
  return out;
}
