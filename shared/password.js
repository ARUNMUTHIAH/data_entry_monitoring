/*
 * Password rules for a new or changed password. Used by the server (the real check) and by the
 * admin form (live checklist), so both always say the same thing.
 */
export const PASSWORD_MIN = 6;
export const PASSWORD_MAX = 200;

export const PASSWORD_RULES = [
  { key: 'len', text: `At least ${PASSWORD_MIN} characters`, test: (p) => p.length >= PASSWORD_MIN },
  { key: 'upper', text: 'One capital letter (A-Z)', test: (p) => /[A-Z]/.test(p) },
  { key: 'lower', text: 'One small letter (a-z)', test: (p) => /[a-z]/.test(p) },
  { key: 'digit', text: 'One digit (0-9)', test: (p) => /\d/.test(p) },
  { key: 'special', text: 'One special character (e.g. @ # $ ! &)', test: (p) => /[^A-Za-z0-9\s]/.test(p) },
];

const COMMON = new Set(['password', 'password1', 'password123', 'passw0rd', 'p@ssw0rd', 'p@ssword1', 'admin@123', 'admin123', 'welcome@1', 'welcome@123', 'qwerty@123', 'abc@123', 'abcd@123', 'test@123', 'india@123']);

/** Strength from 0 to 5 = how many rules are met. */
export const passwordScore = (pw) => PASSWORD_RULES.filter((r) => r.test(String(pw || ''))).length;

/** A message when the password is not allowed, or '' when it is fine. */
export function passwordProblem(pw, username = '') {
  const p = String(pw || '');
  if (p.length > PASSWORD_MAX) return `The password can have at most ${PASSWORD_MAX} characters.`;
  if (/\s/.test(p)) return 'The password must not contain spaces.';
  const missing = PASSWORD_RULES.filter((r) => !r.test(p));
  if (missing.length) return `The password needs: ${missing.map((r) => r.text.charAt(0).toLowerCase() + r.text.slice(1)).join(', ')}.`;
  if (COMMON.has(p.toLowerCase())) return 'That password is too easy to guess. Choose another.';
  if (username && p.toLowerCase().includes(String(username).toLowerCase())) return 'The password must not contain the username.';
  return '';
}
