// RFID tag numbers read from the tag reader (or typed when a tag cannot be read).
// The reader works like a keyboard: it types the tag number and presses Enter.
// A tag number is kept without spaces and in capitals, so "e2 80 68 94" and "E2806894" are the same tag.

export const RFID_MIN = 4;
export const RFID_MAX = 64;

/** The tag number as it is stored: no spaces, capitals. */
export const cleanTag = (raw) => String(raw ?? '').replace(/\s+/g, '').toUpperCase();

/** What is wrong with a tag number, or null when it is fine. */
export function tagProblem(raw) {
  const t = cleanTag(raw);
  if (!t) return 'No tag number was read.';
  if (t.length < RFID_MIN) return `A tag number has at least ${RFID_MIN} characters. Read the tag again.`;
  if (t.length > RFID_MAX) return `A tag number has at most ${RFID_MAX} characters. Read the tag again.`;
  if (!/^[A-Z0-9:._-]+$/.test(t)) return 'A tag number has only letters, digits and : . _ -. Read the tag again.';
  return null;
}

/** A printed ISBN-13 barcode (978 / 979 with a valid check digit): scanned by mistake, not a tag. */
export function looksLikeIsbn13(raw) {
  const s = String(raw ?? '').replace(/[\s-]/g, '');
  if (!/^97[89]\d{10}$/.test(s)) return false;
  const sum = s.slice(0, 12).split('').reduce((a, d, i) => a + Number(d) * (i % 2 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === Number(s[12]);
}
