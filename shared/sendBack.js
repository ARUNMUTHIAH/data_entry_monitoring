// A record the reviewer sent back: only the fields the reviewer questioned can be changed by the operator
// (so a correct ISBN, title … is not changed by mistake while fixing something else).
// Shared by the server (which refuses other changes) and the React app (which locks the other fields).

// Fields that follow from a questioned field and must be able to change with it
const FOLLOWS = {
  author: ['bookNumber', 'callNumber'],
  title: ['bookNumber', 'callNumber'],
  year: ['bookNumber', 'callNumber'],
  ddc: ['classScheme', 'callNumber'],
  classScheme: ['ddc', 'callNumber'],
  bookNumber: ['callNumber'],
};

/**
 * The fields the operator may change on a sent-back record, from the questioned field keys.
 * Returns null when the reviewer questioned no particular field: then every field can be changed.
 */
export function sendBackEditable(fieldKeys = []) {
  const keys = [...new Set((fieldKeys || []).filter(Boolean).map(String))];
  if (!keys.length) return null;
  const out = new Set(keys);
  for (const k of keys) for (const f of FOLLOWS[k] || []) out.add(f);
  return [...out];
}

// When the reviewer questioned no particular field (e.g. a spot check) and the checks find no problem
export const SEND_BACK_MAIN_FIELDS = ['isbn', 'title', 'author', 'publisher', 'year', 'ddc'];

/** The fields with a problem in a check result ({ field, checks } from the record checks). */
export function problemFields(result) {
  const keys = new Set(Object.entries(result?.field || {}).filter(([, v]) => v && v.tone !== 'green').map(([k]) => k));
  for (const c of result?.checks || []) if (c.field && c.tone !== 'green') keys.add(c.field);
  return [...keys];
}

/** No particular field questioned: the fields with a problem, else the main book details (those on the form). */
export const spotCheckEditable = (problems, formKeys) => sendBackEditable(
  problems.length ? problems : SEND_BACK_MAIN_FIELDS.filter((k) => formKeys.includes(k)),
);
