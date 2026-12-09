// Contractors, each person's work basis and pay terms, and what each person earned in a period. All from MySQL.
//
// Work basis of a person (operators.engagement):
//   contractor  referred by / works through a contractor (agency) -> operators.contractor_id
//   referral    referred by a member of the office staff -> operators.referred_by (name)
//   freelance   own contract with the project
//   staff       company staff on the payroll (pay terms optional: salary is usually paid outside this app)
// Work done (operators.work_role): entry = book data entry, tagging = RFID tagging, both
// Pay terms: the person's own (operators.pay_type / pay_rate), else the contractor's (contractors.pay_type / pay_rate).
//   per_book  rupees for each ACCEPTED book (books in review or sent back are paid once accepted)
//   per_day   rupees for each day worked: full day from Settings "Full day" working hours, half day from "Half day"
//   per_hour  rupees for each WORKING hour (breaks are not paid)
//   project   a fixed amount for the whole project (shown in full on the pay sheet)
import { db } from './db.js';
import { getProject } from './shift.js';
import { localDate, dayMonth, timeLabel, TZ_OFFSET } from './time.js';
import { csvCell } from './security.js'; // CSV cells safe from formula injection

const q = async (sql, params = []) => (await db().query(sql, params))[0];
const n = (v) => Number(v || 0);
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A rupee amount as typed: digits, at most 2 decimals, never negative or in e-notation ("1e3"). */
export const MONEY = /^\d{1,9}(\.\d{1,2})?$/;

export const PAY_TYPES = {
  per_book: { label: 'Per book', unit: 'book', help: 'for each accepted book' },
  per_day: { label: 'Per day', unit: 'day', help: 'for each day worked (half day counts half)' },
  per_hour: { label: 'Per hour', unit: 'hour', help: 'for each working hour (breaks not paid)' },
  project: { label: 'Project based', unit: 'project', help: 'a fixed amount for the whole project' },
};
export const ENGAGEMENTS = {
  contractor: { label: 'Referred by a contractor', short: 'Contractor' },
  referral: { label: 'Referred by office staff', short: 'Office referral' },
  freelance: { label: 'Own contract (freelance)', short: 'Own contract' },
  staff: { label: 'Company staff (on payroll)', short: 'Company staff' },
};
export const WORK_ROLES = {
  entry: 'Data entry',
  tagging: 'RFID tagging',
  both: 'Data entry and tagging',
};

/** 0.5 -> "0.50", 12 -> "12", 12.5 -> "12.50" */
const money = (v) => { const x = Number(v || 0); return Number.isInteger(x) ? x.toLocaleString('en-IN') : x.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
export const rupees = (v) => `₹${money(Math.round(Number(v || 0) * 100) / 100)}`;
export const rateLabel = (type, rate) => {
  if (!type || !PAY_TYPES[type] || !(Number(rate) > 0)) return 'Not set';
  return type === 'project' ? `₹${money(rate)} for the project` : `₹${money(rate)} per ${PAY_TYPES[type].unit}`;
};

/** SELECT columns for an operator's basis (needs `operators o` and `LEFT JOIN contractors k ON k.id = o.contractor_id`). */
export const BASIS_COLS = 'o.engagement, o.contractor_id, o.referred_by, o.work_role, o.pay_type, o.pay_rate, k.name contractor_name, k.pay_type c_pay_type, k.pay_rate c_pay_rate';
export const BASIS_JOIN = 'LEFT JOIN contractors k ON k.id = o.contractor_id';

/** The terms that apply to a person: { type, rate, from: 'own' | 'contractor' | 'standard' | null }
 *  Order: 1. the person's own rate, 2. their contractor's rate (referred by a contractor whose terms are set),
 *  3. the standard rate for the person's payment basis (Contractor payment > Standard rates). */
export function termsOf(o) {
  if (o.pay_type && n(o.pay_rate) > 0) return { type: o.pay_type, rate: n(o.pay_rate), from: 'own' };
  if (o.engagement === 'contractor' && o.c_pay_type && n(o.c_pay_rate) > 0) return { type: o.c_pay_type, rate: n(o.c_pay_rate), from: 'contractor' };
  if (o.pay_type) return { type: o.pay_type, rate: n(RATES?.[o.pay_type]), from: 'standard' };
  return { type: null, rate: 0, from: null };
}

/** "Priya; Arun" -> ['Priya', 'Arun'] (office staff who referred a person). */
export const staffNames = (v) => String(v || '').split(';').map((x) => x.trim()).filter(Boolean);

/** Everything a screen needs to show a person's basis. */
export function basisOf(o) {
  const eng = ENGAGEMENTS[o.engagement] ? o.engagement : 'contractor';
  const t = termsOf(o);
  return {
    engagement: eng,
    engagementLabel: ENGAGEMENTS[eng].label,
    contractorId: o.contractor_id || null,
    contractor: eng === 'contractor' ? o.contractor_name || '' : '',
    referredBy: eng === 'referral' ? o.referred_by || '' : '',
    referredByList: eng === 'referral' ? staffNames(o.referred_by) : [],
    workRole: WORK_ROLES[o.work_role] ? o.work_role : 'entry',
    workRoleLabel: WORK_ROLES[o.work_role] || WORK_ROLES.entry,
    // "Contractor · Sri Sai Agencies", "Referred by Priya (office)", "Own contract", "Company staff"
    label: eng === 'contractor' ? (o.contractor_name ? `Contractor · ${o.contractor_name}` : 'Contractor · not given')
      : eng === 'referral' ? (o.referred_by ? `Referred by ${staffNames(o.referred_by).join(' and ')} (office)` : 'Office referral · name not given')
        : ENGAGEMENTS[eng].short,
    payType: o.pay_type || '', payRate: o.pay_rate == null ? '' : n(o.pay_rate),
    terms: { type: t.type, rate: t.rate, from: t.from, label: rateLabel(t.type, t.rate) },
  };
}

/** Basis fields from the operator form -> operators columns (only what was sent). Throws on a bad value. */
export async function readBasis(body) {
  const change = {};
  if (body.engagement !== undefined) {
    if (!ENGAGEMENTS[body.engagement]) throw bad('Choose how this person came: referred by a contractor, by office staff, own contract, or company staff.');
    change.engagement = body.engagement;
  }
  if (body.referredBy !== undefined) {
    // One or more office staff: a list, or names separated by ";"
    const names = (Array.isArray(body.referredBy) ? body.referredBy : String(body.referredBy || '').split(';'))
      .map((x) => String(x ?? '').trim().replace(/\s+/g, ' ')).filter(Boolean);
    const uniq = [...new Map(names.map((x) => [x.toLowerCase(), x])).values()];
    if (uniq.some((x) => x.length > 120)) throw bad('Each staff name can have at most 120 characters.');
    if (uniq.length > 5) throw bad('Enter at most 5 office staff members.');
    const joined = uniq.join('; ');
    if (joined.length > 255) throw bad('The staff names are too long together. Shorten them.');
    change.referred_by = joined || null;
  }
  if (change.engagement && change.engagement !== 'referral') change.referred_by = null;
  if (change.engagement === 'referral' && !change.referred_by) throw bad('Enter the name of the office staff member who referred this person.');
  if (body.workRole !== undefined) {
    if (!WORK_ROLES[body.workRole]) throw bad('Choose the work: data entry, RFID tagging, or both.');
    change.work_role = body.workRole;
  }
  if (body.contractorId !== undefined) {
    const id = body.contractorId === '' || body.contractorId === null ? null : Number(body.contractorId);
    if (id !== null) {
      const [[k]] = await db().query('SELECT id FROM contractors WHERE id = ?', [id]);
      if (!k) throw bad('That contractor was not found. Add it under Operators > Contractors.');
    }
    change.contractor_id = id;
  }
  if (change.engagement && change.engagement !== 'contractor') change.contractor_id = null;
  if (body.payType !== undefined) {
    if (body.payType === '' || body.payType === null) { change.pay_type = null; change.pay_rate = null; } else {
      if (!PAY_TYPES[body.payType]) throw bad('Unknown pay type.');
      // Empty rate = the standard rate for this pay type
      const empty = body.payRate === '' || body.payRate === null || body.payRate === undefined;
      const r = Number(body.payRate);
      if (!empty && !MONEY.test(String(body.payRate).trim())) throw bad('Rate: type rupees with at most 2 decimals, for example 0.50 or 600. Negative amounts are not allowed.');
      if (empty) {
        const std = (await ensureRates())[body.payType];
        if (!(std > 0)) throw bad(`There is no standard rate for "${PAY_TYPES[body.payType].label}" yet. Enter a rate, or set it in Contractor payment > Standard rates.`);
      } else if (!(r > 0 && r < 100000000)) throw bad(body.payType === 'project' ? 'Enter the amount for the whole project in rupees, for example 15000.' : 'Enter the rate in rupees, for example 0.50 for 50 paise a book.');
      change.pay_type = body.payType; change.pay_rate = empty ? null : Math.round(r * 100) / 100;
    }
  }
  if (['freelance', 'referral'].includes(change.engagement) && body.payType === '') throw bad('Someone on their own contract or referred by office staff needs their own pay terms.');
  return change;
}

/* ===================================================================== Contractors */
const MOBILE = (raw) => {
  let d = String(raw || '').replace(/[\s\-()]/g, '');
  if (!d) return null;
  if (d.startsWith('+91')) d = d.slice(3); else if (/^91\d{10}$/.test(d)) d = d.slice(2); else if (/^0\d{10}$/.test(d)) d = d.slice(1);
  if (!/^[6-9]\d{9}$/.test(d)) throw bad('Contractor mobile: enter a 10-digit number, for example 98765 43210.');
  return d;
};
const opt = (v, max) => String(v ?? '').trim().slice(0, max) || null;

export async function listContractors() {
  await ensureRates();
  const rows = await q(
    `SELECT k.*, (SELECT COUNT(*) FROM operators o JOIN users u ON u.code = o.user_code WHERE o.contractor_id = k.id AND u.status <> 'disabled') people,
            (SELECT p.uploaded_at FROM contractor_photos p WHERE p.contractor_id = k.id) photo_at
     FROM contractors k WHERE k.project_id = 1 ORDER BY k.status = 'inactive', k.name`);
  return rows.map((k) => ({
    id: k.id, name: k.name, phone: k.phone || '', company: k.company || '', email: k.email || '', address: k.address || '',
    gstin: k.gstin || '', pan: k.pan || '', bankAccount: k.bank_account || '', ifsc: k.ifsc || '',
    notes: k.notes || '', status: k.status, photo: k.photo_at ? { v: new Date(k.photo_at).getTime() } : null,
    payType: n(k.pay_rate) > 0 ? k.pay_type : '', payRate: n(k.pay_rate) || '', terms: rateLabel(k.pay_type, k.pay_rate), people: n(k.people),
  }));
}

/** Creates (no id) or updates a contractor. Name and mobile are mandatory; the other details and the pay terms are optional. */
export async function saveContractor(id, body = {}) {
  const name = String(body.name || '').trim();
  if (!name) throw bad('Enter the contractor name.');
  const phone = MOBILE(body.phone);
  if (!phone) throw bad('Enter the contractor mobile number.');
  const email = opt(body.email, 150);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('The email address does not look right.');
  const gstin = opt(body.gstin, 15)?.toUpperCase() || null;
  if (gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/.test(gstin)) throw bad('GSTIN must be 15 characters, for example 33ABCDE1234F1Z5.');
  const pan = opt(body.pan, 10)?.toUpperCase() || null;
  if (pan && !/^[A-Z]{5}\d{4}[A-Z]$/.test(pan)) throw bad('PAN must look like ABCDE1234F.');
  const bank = opt(body.bankAccount, 30)?.replace(/\s/g, '') || null;
  if (bank && !/^\d{6,18}$/.test(bank)) throw bad('Bank account number: 6 to 18 digits.');
  const ifsc = opt(body.ifsc, 11)?.toUpperCase() || null;
  if (ifsc && !/^[A-Z]{4}0[A-Z\d]{6}$/.test(ifsc)) throw bad('IFSC must look like SBIN0001234.');
  let payType = 'per_book'; let payRate = 0; // rate 0 = no pay terms of its own
  if (body.payType) {
    if (!PAY_TYPES[body.payType]) throw bad('Unknown pay type.');
    const rate = Number(body.payRate);
    if (!MONEY.test(String(body.payRate ?? '').trim()) || !(rate > 0 && rate < 100000000)) throw bad('Enter the contractor rate in rupees (for example 0.50 or 600), or leave the pay terms empty.');
    payType = body.payType; payRate = Math.round(rate * 100) / 100;
  }
  const row = {
    name: name.slice(0, 150), phone, company: opt(body.company, 150), email, address: opt(body.address, 400), gstin, pan, bank_account: bank, ifsc,
    pay_type: payType, pay_rate: payRate, notes: opt(body.notes, 300), status: body.status === 'inactive' ? 'inactive' : 'active',
  };
  const [[dup]] = await db().query('SELECT id FROM contractors WHERE project_id = 1 AND name = ? AND id <> ?', [row.name, Number(id) || 0]);
  if (dup) throw bad('A contractor with this name already exists.');
  const [[dupPhone]] = await db().query('SELECT name FROM contractors WHERE project_id = 1 AND phone = ? AND id <> ?', [phone, Number(id) || 0]);
  if (dupPhone) throw bad(`This mobile number is already used by the contractor ${dupPhone.name}.`);
  if (id) {
    const [r] = await db().query('UPDATE contractors SET ? WHERE id = ? AND project_id = 1', [row, Number(id)]);
    if (!r.affectedRows) throw bad('Contractor not found.', 404);
    return Number(id);
  }
  const [r] = await db().query('INSERT INTO contractors SET ?', [{ ...row, project_id: 1 }]);
  return r.insertId;
}

/* ===================================================================== Standard rates
   The admin sets these once (Contractor payment > Standard rates). A person whose pay type has no rate of
   their own is paid at the standard rate for that type. */
let RATES = null;
export async function loadRates() {
  const rows = await q('SELECT pay_type, rate FROM pay_rates WHERE project_id = 1');
  const out = Object.fromEntries(Object.keys(PAY_TYPES).map((k) => [k, 0]));
  for (const r of rows) out[r.pay_type] = n(r.rate);
  RATES = out;
  return out;
}
export const ensureRates = async () => RATES || loadRates();
export async function getRates() {
  const r = await loadRates();
  const [use] = await db().query("SELECT pay_type, COUNT(*) c FROM operators WHERE pay_type IS NOT NULL AND (pay_rate IS NULL OR pay_rate = 0) GROUP BY pay_type");
  const users = Object.fromEntries(use.map((x) => [x.pay_type, n(x.c)]));
  return {
    rates: Object.entries(PAY_TYPES).map(([k, v]) => ({ key: k, label: v.label, unit: v.unit, help: v.help, rate: r[k] || '', people: users[k] || 0, text: rateLabel(k, r[k]) })),
  };
}
export async function saveRates(body = {}) {
  const save = [];
  for (const k of Object.keys(PAY_TYPES)) {
    if (body[k] === undefined) continue;
    const raw = body[k] === null ? '' : String(body[k]).trim();
    if (raw !== '' && !MONEY.test(raw)) throw bad(`${PAY_TYPES[k].label}: "${raw.slice(0, 20)}" is not an amount. Type rupees with at most 2 decimals, for example 0.50 or 600. Negative amounts are not allowed.`);
    const v = raw === '' ? 0 : Number(raw);
    if (!(v >= 0 && v < 100000000)) throw bad(`${PAY_TYPES[k].label}: enter an amount below ₹10,00,00,000, or leave it empty.`);
    save.push([k, Math.round(v * 100) / 100]);
  }
  // Nothing is saved when one of the rates is wrong
  for (const [k, v] of save) await db().query('INSERT INTO pay_rates (project_id, pay_type, rate) VALUES (1, ?, ?) ON DUPLICATE KEY UPDATE rate = VALUES(rate)', [k, v]);
  return loadRates();
}

/* ===================================================================== Pay: earned, paid, due
   Earned = all work up to a date, on each person's terms. Paid = every approved payment (not cancelled).
   Due = earned - paid. Approving a person pays the due amount (or part of it) and records it as paid,
   so the same work can never be paid twice. */
const PAY_LOCK = 'dem_pay_approve';

/** Earned, paid and due for every person, for work up to `upTo` (default today). */
export async function payDue(upTo) {
  const p = await getProject();
  await ensureRates();
  const today = localDate();
  const t = DATE.test(upTo || '') && upTo <= today ? upTo : today;
  const local = (col) => `DATE(CONVERT_TZ(${col}, '+00:00', '${TZ_OFFSET}'))`;
  const [people, accepted, pending, days, paidRows, history] = await Promise.all([
    q(`SELECT u.code id, u.full_name name, u.status, ${BASIS_COLS} FROM users u JOIN operators o ON o.user_code = u.code ${BASIS_JOIN}
       WHERE u.role = 'operator' ORDER BY u.full_name`),
    q(`SELECT operator_id id, COUNT(*) c FROM books WHERE status IN ('accepted','exported','loaded') AND ${local('COALESCE(accepted_at, created_at)')} <= ? GROUP BY operator_id`, [t]),
    q(`SELECT operator_id id, COUNT(*) c FROM books WHERE status IN ('entered','in_review','sent_back') AND ${local('created_at')} <= ? GROUP BY operator_id`, [t]),
    q(`SELECT a.operator_code id, a.work_date d,
              COALESCE(SUM(CASE WHEN s.kind = 'entering' THEN TIMESTAMPDIFF(SECOND, s.started_at, COALESCE(s.ended_at, UTC_TIMESTAMP())) END), 0) sec
       FROM attendance_days a LEFT JOIN activity_segments s ON s.attendance_id = a.id
       WHERE a.work_date <= ? AND a.status = 'present' AND a.login_at IS NOT NULL
       GROUP BY a.operator_code, a.work_date`, [t]),
    q('SELECT operator_code id, SUM(amount) paid, COUNT(*) c, MAX(approved_at) last FROM pay_payments WHERE project_id = 1 AND cancelled_at IS NULL GROUP BY operator_code'),
    q(`SELECT pp.*, u.full_name name, k.name contractor_name, a.full_name approver, c.full_name canceller
       FROM pay_payments pp JOIN users u ON u.code = pp.operator_code LEFT JOIN contractors k ON k.id = pp.contractor_id
       LEFT JOIN users a ON a.code = pp.approved_by LEFT JOIN users c ON c.code = pp.cancelled_by
       WHERE pp.project_id = 1 ORDER BY pp.id DESC LIMIT 100`),
  ]);
  const acc = Object.fromEntries(accepted.map((r) => [r.id, n(r.c)]));
  const pend = Object.fromEntries(pending.map((r) => [r.id, n(r.c)]));
  const paid = Object.fromEntries(paidRows.map((r) => [r.id, r]));
  const paidEver = Object.fromEntries(history.map((h) => [h.operator_code, true])); // cancelled payments too
  const fullSec = p.targets.fullDayHours * 3600;
  const halfSec = p.targets.halfDayHours * 3600;
  const r2 = (v) => Math.round(v * 100) / 100;

  const rows = people.map((o) => {
    const mine = days.filter((d) => d.id === o.id);
    const sec = mine.reduce((a, d) => a + n(d.sec), 0);
    const full = mine.filter((d) => n(d.sec) >= fullSec).length;
    const half = mine.filter((d) => n(d.sec) >= halfSec && n(d.sec) < fullSec).length;
    const hours = r2(sec / 3600);
    const books = acc[o.id] || 0;
    const dayUnits = full + half / 2;
    const b = basisOf(o);
    const type = b.terms.rate > 0 ? b.terms.type : null;
    const rate = type ? b.terms.rate : 0;
    const qty = type === 'per_book' ? books : type === 'per_day' ? dayUnits : type === 'per_hour' ? hours : type === 'project' ? 1 : 0;
    const earned = r2(qty * rate);
    const paidSum = r2(n(paid[o.id]?.paid));
    const due = r2(earned - paidSum);
    const qtyLabel = type === 'per_book' ? `${books.toLocaleString('en-IN')} books`
      : type === 'per_day' ? `${dayUnits.toLocaleString('en-IN')} days`
        : type === 'per_hour' ? `${hours.toLocaleString('en-IN')} h` : type === 'project' ? 'whole project' : '—';
    const status = !type ? (b.engagement === 'staff' ? { key: 'payroll', label: 'On payroll', tone: 'gray' } : { key: 'notset', label: 'Pay not set', tone: 'red' })
      : due > 0.004 ? (paidSum > 0 ? { key: 'part', label: 'Part paid', tone: 'amber' } : { key: 'due', label: 'Due', tone: 'amber' })
        : due < -0.004 ? { key: 'ahead', label: 'Paid ahead', tone: 'gray' }
          : earned > 0 ? { key: 'paid', label: 'Paid up', tone: 'green' } : { key: 'none', label: 'Nothing earned yet', tone: 'gray' };
    return {
      id: o.id, name: o.name, disabled: o.status === 'disabled', basis: b, workRole: b.workRoleLabel,
      books, pendingBooks: pend[o.id] || 0,
      daysPresent: mine.length, fullDays: full, halfDays: half, shortDays: mine.length - full - half, dayUnits,
      hours, hoursLabel: `${Math.floor(sec / 3600)} h ${String(Math.round((sec % 3600) / 60)).padStart(2, '0')} m`,
      payType: type, uses: type, rate, qty, qtyLabel,
      calc: !type ? (b.engagement === 'staff' ? 'Salary paid outside this app' : 'Set pay terms in Operators')
        : type === 'project' ? `Fixed ${rateLabel(type, rate)}` : `${qtyLabel} × ${rateLabel(type, rate).replace(' per ', ' / ')}`,
      earned, paid: paidSum, due, payments: n(paid[o.id]?.c),
      earnedLabel: type ? rupees(earned) : '—', paidLabel: paidSum ? rupees(paidSum) : '—', dueLabel: type ? rupees(Math.max(0, due)) : '—',
      lastPaid: paid[o.id]?.last ? dayMonth(paid[o.id].last) : '',
      status,
    };
  }).filter((r) => !r.disabled || r.books || r.pendingBooks || r.daysPresent || r.paid || r.payments || paidEver[r.id]);

  // Group: each contractor, then office referrals, own contract, company staff
  const groups = new Map();
  for (const r of rows) {
    const key = r.basis.engagement === 'contractor' ? `c:${r.basis.contractorId || 0}` : r.basis.engagement;
    if (!groups.has(key)) {
      groups.set(key, {
        key, kind: r.basis.engagement, contractorId: r.basis.engagement === 'contractor' ? r.basis.contractorId : null,
        title: r.basis.engagement === 'contractor' ? (r.basis.contractor || 'Contractor not chosen') : ENGAGEMENTS[r.basis.engagement].label,
        rows: [],
      });
    }
    groups.get(key).rows.push(r);
  }
  const order = { contractor: 0, referral: 1, freelance: 2, staff: 3 };
  const sum = (list, k) => r2(list.reduce((a, r) => a + r[k], 0));
  const dueOf = (list) => r2(list.reduce((a, r) => a + Math.max(0, r.due), 0));
  const list = [...groups.values()]
    .sort((a, b) => order[a.kind] - order[b.kind] || a.title.localeCompare(b.title))
    .map((g) => ({
      ...g, people: g.rows.length,
      earned: sum(g.rows, 'earned'), paid: sum(g.rows, 'paid'), due: dueOf(g.rows),
      earnedLabel: rupees(sum(g.rows, 'earned')), paidLabel: rupees(sum(g.rows, 'paid')), dueLabel: rupees(dueOf(g.rows)),
      peopleDue: g.rows.filter((r) => r.due > 0.004 && r.payType).length,
    }));
  const totalDue = dueOf(rows);
  return {
    upTo: t, today, upToLabel: dayMonth(`${t}T12:00:00Z`),
    rules: {
      fullDayHours: p.targets.fullDayHours, halfDayHours: p.targets.halfDayHours,
      text: `Per book: accepted books only. Per day: a full day from ${p.targets.fullDayHours} working hours, a half day from ${p.targets.halfDayHours}. Per hour: working hours only (breaks are not paid). Project based: the fixed amount.`,
    },
    standard: Object.entries(RATES || {}).map(([k, v]) => ({ key: k, text: rateLabel(k, v) })),
    stats: {
      earned: rupees(sum(rows, 'earned')), paid: rupees(sum(rows, 'paid')), due: rupees(totalDue),
      peopleDue: rows.filter((r) => r.due > 0.004 && r.payType).length, people: rows.length,
      notSet: rows.filter((r) => r.status.key === 'notset').map((r) => r.name),
      pendingBooks: rows.reduce((a, r) => a + r.pendingBooks, 0),
    },
    groups: list,
    history: history.map((h) => ({
      id: h.id, name: h.name, operator: h.operator_code, contractor: h.contractor_name || '',
      amount: rupees(h.amount), upTo: dayMonth(`${h.up_to}T12:00:00Z`),
      basis: h.pay_type ? `${n(h.quantity).toLocaleString('en-IN')} × ${rateLabel(h.pay_type, h.rate)}` : '',
      reference: h.reference || '', note: h.note || '', by: h.approver || h.approved_by, when: `${dayMonth(h.approved_at)}, ${timeLabel(h.approved_at)}`,
      cancelled: h.cancelled_at ? `Cancelled ${dayMonth(h.cancelled_at)} by ${h.canceller || h.cancelled_by}${h.cancel_reason ? `: ${h.cancel_reason}` : ''}` : '',
    })),
  };
}

/**
 * Approve and pay. items: [{ id: operator code, amount, expected }]. `expected` is the due amount the admin saw;
 * if the work changed since, nothing is paid. `amount` may be less than the due amount (part payment), never more.
 */
export async function approvePayments(user, { items, upTo, reference, note } = {}) {
  const list = (Array.isArray(items) ? items : []).filter((x) => x && x.id);
  if (!list.length) throw bad('Choose who to pay.');
  const conn = await db().getConnection();
  try {
    const [[lk]] = await conn.query('SELECT GET_LOCK(?, 10) ok', [PAY_LOCK]);
    if (!lk.ok) throw bad('Another payment is being approved. Try again in a moment.');
    try {
      const d = await payDue(upTo);
      const all = d.groups.flatMap((g) => g.rows);
      const rows = [];
      for (const it of list) {
        const r = all.find((x) => x.id === it.id);
        if (!r) throw bad(`Operator ${it.id} was not found.`);
        if (!r.payType) throw bad(`${r.name} has no pay terms. Set them in Operators first.`);
        if (!(r.due > 0.004)) throw bad(`${r.name} has nothing due.`);
        if (it.expected !== undefined && Math.abs(Number(it.expected) - r.due) > 0.009) {
          throw bad(`The amount due to ${r.name} is now ${rupees(r.due)} (it was ${rupees(it.expected)} when the page loaded). Check it and approve again.`);
        }
        const rawAmt = it.amount === undefined || it.amount === null ? String(r.due) : String(it.amount).trim();
        if (!/^\d{1,9}(\.\d+)?$/.test(rawAmt)) throw bad(`Amount for ${r.name}: "${rawAmt.slice(0, 20)}" is not an amount. Type rupees, for example 250 or 250.50.`);
        const amount = Math.round(Number(rawAmt) * 100) / 100;
        if (!(amount > 0)) throw bad(`Enter the amount to pay ${r.name} (more than ₹0).`);
        if (amount > r.due + 0.009) throw bad(`${r.name} can be paid at most ${rupees(r.due)}.`);
        rows.push({ r, amount });
      }
      await conn.beginTransaction();
      for (const { r, amount } of rows) {
        await conn.query('INSERT INTO pay_payments SET ?', [{
          project_id: 1, operator_code: r.id, contractor_id: r.basis.engagement === 'contractor' ? r.basis.contractorId : null,
          up_to: d.upTo, pay_type: r.payType, rate: r.rate, quantity: r.qty, earned: r.earned, amount,
          reference: String(reference || '').trim().slice(0, 100) || null, note: String(note || '').trim().slice(0, 300) || null,
          approved_by: user.id,
        }]);
      }
      await conn.commit();
      return { paid: rows.length, amount: rupees(rows.reduce((a, x) => a + x.amount, 0)), names: rows.map((x) => x.r.name) };
    } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { await conn.query('SELECT RELEASE_LOCK(?)', [PAY_LOCK]); }
  } finally { conn.release(); }
}

/** Undo a payment entered by mistake. It stays in the history, marked cancelled, and the amount is due again. */
export async function cancelPayment(user, id, reason) {
  const [r] = await db().query(
    'UPDATE pay_payments SET cancelled_at = UTC_TIMESTAMP(), cancelled_by = ?, cancel_reason = ? WHERE id = ? AND project_id = 1 AND cancelled_at IS NULL',
    [user.id, String(reason || '').trim().slice(0, 200) || null, Number(id)]);
  if (!r.affectedRows) throw bad('That payment was not found or is already cancelled.', 404);
}


/** The pay sheet as CSV (opens in Excel). */
export async function payDueCsv(upTo, res) {
  const d = await payDue(upTo);
  const head = ['Group', 'Operator ID', 'Name', 'Work basis', 'Work done', 'Pay terms', 'Accepted books', 'Books not yet accepted', 'Days present', 'Full days', 'Half days', 'Working hours', 'Earned (Rs)', 'Paid (Rs)', 'Due (Rs)', 'Status'];
  const lines = [head.map(csvCell).join(',')];
  for (const g of d.groups) {
    for (const r of g.rows) {
      lines.push([g.title, r.id, r.name, r.basis.label, r.workRole, r.basis.terms.label, r.books, r.pendingBooks, r.daysPresent, r.fullDays, r.halfDays, r.hours,
        r.earned.toFixed(2), r.paid.toFixed(2), Math.max(0, r.due).toFixed(2), r.status.label].map(csvCell).join(','));
    }
    lines.push([`${g.title} total`, '', '', '', '', '', '', '', '', '', '', '', g.earned.toFixed(2), g.paid.toFixed(2), g.due.toFixed(2), ''].map(csvCell).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="pay-sheet-up-to-${d.upTo}.csv"`);
  res.send(`﻿${lines.join('\r\n')}\r\n`);
}
