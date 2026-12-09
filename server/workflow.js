// What happens to a record after it is saved, edited, reviewed or sent back.
//   saved/edited -> checks become rows in book_flags; a record with flags waits in the review queue (status in_review),
//                   a clean record is accepted at once (or picked for a random spot check)
//   reviewed     -> accept / apply the suggestion / send back to the operator
import { db, rowToRecord, COLUMNS } from './db.js';
import { checkParams, enabledChecks } from './refdata.js';

export const FLAG_LABEL = {
  spelling: 'Spelling', ddc: 'DDC differs', empty: 'Empty field', isbn: 'ISBN check digit', format: 'Format', duplicate: 'Possible duplicate', spot: 'Spot check sample', other: 'Corrected',
};
export const FLAG_TABS = [
  ['all', 'All'], ['spelling', 'Spelling'], ['ddc', 'DDC'], ['empty', 'Empty field'], ['isbn', 'ISBN'], ['format', 'Format'], ['duplicate', 'Duplicate'], ['spot', 'Spot check'], ['other', 'Corrected'],
];
const typeOf = (c) => {
  if (c.spelling) return 'spelling';
  if (c.bold === 'ISBN') return 'isbn';
  if (c.bold === 'Possible duplicate') return 'duplicate';
  if (c.bold === 'DDC') return 'ddc';
  if (c.bold === 'Publisher') return 'spelling';
  if (c.bold === 'Mandatory') return 'empty';
  return 'format';
};
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** The checks result -> rows for book_flags (without book_id). */
export function flagsFromResult(result, fields) {
  return result.checks.filter((c) => c.tone !== 'green').map((c) => {
    const type = typeOf(c);
    const title = clean(`${c.bold || ''}${c.text && !/^[:\s]/.test(c.text) ? ' ' : ''}${c.text || ''}`).replace(/^(\w+):/, '$1:');
    let suggested = c.fix?.value ?? null;
    let reason = null; let confidence = null;
    if (type === 'ddc' && result.suggestion) {
      suggested = result.suggestion.number;
      reason = `${result.suggestion.label}. ${result.suggestion.reason}`;
      confidence = String(result.suggestion.confidence || '').toLowerCase() || null;
    }
    return {
      check_key: { spelling: 'spell', ddc: 'ddc', isbn: 'isbn', duplicate: 'dup', empty: 'empty' }[type] || null,
      flag_type: type,
      kind: c.kind === 'AI' ? 'ai' : 'rule',
      tone: c.tone === 'red' ? 'red' : 'amber',
      field_key: c.field || null,
      title: title.slice(0, 200),
      reason: reason || title,
      entered_value: c.field ? String(fields[c.field] ?? '').slice(0, 500) : null,
      suggested_value: suggested !== null && suggested !== undefined ? String(suggested).slice(0, 500) : null,
      confidence,
    };
  });
}

/** Right-first-time share of an operator's records (0-100), used to pick more spot checks for weaker operators. */
export const operatorRftOf = (operator) => operatorRft(db(), operator);
async function operatorRft(conn, operator) {
  const [[r]] = await conn.query('SELECT COUNT(*) n, SUM(flag_count = 0) clean FROM books WHERE operator_id = ?', [operator]);
  return r.n ? (100 * Number(r.clean)) / r.n : 100;
}

/**
 * A brand-new save, worked out before the insert so it can be written in the same transaction (fewer round trips to
 * the database than afterSave, which is for edits). Same rules as afterSave: flags go to the review queue, a clean
 * record is accepted at once or picked for a random spot check.
 * Returns { copy(i) -> { columns, flags } } where columns go on the books row and flags are book_flags rows.
 */
export async function planNewSave(result, fields, operator, quantity, rftKnown = null) {
  const flags = flagsFromResult(result, fields);
  const on = enabledChecks();
  const spot = checkParams('spot');
  // The operator's right-first-time share only matters for clean records (how often to pick a spot check)
  const rft = !flags.length && on.spot !== false ? (rftKnown ?? await operatorRft(db(), operator)) : 100;
  const copies = Array.from({ length: quantity }, () => {
    const rows = flags.map((f) => ({ ...f }));
    if (!rows.length && on.spot !== false) {
      const pct = rft < (spot.lowRftBelow ?? 95) ? (spot.lowRftPercent ?? 10) : (spot.percent ?? 3);
      if (Math.random() * 100 < pct) rows.push({ check_key: 'spot', flag_type: 'spot', kind: 'rule', tone: 'gray', title: 'Random spot check', reason: 'This clean record was picked at random for a human look. Check it against the book and accept it if it is right.' });
    }
    const realFlags = rows.filter((r) => r.flag_type !== 'spot' && r.flag_type !== 'other').length;
    const columns = rows.length
      ? { flag_count: realFlags, status: 'in_review', accepted_by: null, accepted_at: null, right_first_time: null }
      : { flag_count: realFlags, status: 'accepted', accepted_by: 'system', accepted_at: new Date(), right_first_time: 1 };
    return { columns, flags: rows };
  });
  return { copy: (i) => copies[i] };
}

/** Inside the insert transaction: the flag rows (and DDC questions) of the new books, in one statement each. */
export async function writeNewSaveRows(conn, ids, plan, result) {
  const flagRows = [];
  const ddcRows = [];
  ids.forEach((id, i) => {
    for (const f of plan.copy(i).flags) {
      flagRows.push({ ...f, book_id: id });
      if (f.flag_type === 'ddc') {
        ddcRows.push({
          book_id: id, entered_ddc: f.entered_value || '', ai_ddc: f.suggested_value || '', ai_alt_ddc: result.suggestion?.alt?.number || null,
          ai_confidence: f.confidence, ai_reason: result.suggestion?.reason?.slice(0, 500) || null,
        });
      }
    }
  });
  await insertMany(conn, 'book_flags', flagRows);
  await insertMany(conn, 'ddc_decisions', ddcRows);
}

/** INSERT of many rows in one statement (rows may have different keys: missing ones are NULL). */
async function insertMany(conn, table, rows) {
  if (!rows.length) return;
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  await conn.query('INSERT INTO ?? (??) VALUES ?', [table, cols, rows.map((r) => cols.map((c) => (r[c] === undefined ? null : r[c])))]);
}

/** The "record saved" event for the operator's timeline. */
export async function logSaveEvent(operator, fields) {
  await db().query('INSERT INTO operator_events SET ?', [{ operator_code: operator, event_type: 'record_saved', detail: String(fields.title || '').slice(0, 255) }]);
}

/**
 * After a save or edit. ids: the book ids written; result: the checks; fields: the values saved.
 * opts.resubmit: the operator corrected a record that was sent back.
 */
export async function afterSave(ids, result, fields, operator, opts = {}) {
  const pool = db();
  const flags = flagsFromResult(result, fields);
  const on = enabledChecks();
  const spot = checkParams('spot');
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const rft = await operatorRft(conn, operator);
    for (const id of ids) {
      const [[b]] = await conn.query('SELECT id, status FROM books WHERE id = ? FOR UPDATE', [id]);
      if (!b) continue;
      // Earlier open flags and waiting DDC questions are replaced by the new check result
      await conn.query("DELETE FROM book_flags WHERE book_id = ? AND status = 'open'", [id]);
      await conn.query("DELETE FROM ddc_decisions WHERE book_id = ? AND status = 'waiting'", [id]);
      const rows = flags.map((f) => ({ ...f, book_id: id }));
      if (opts.resubmit) rows.push({ book_id: id, flag_type: 'other', kind: 'rule', tone: 'gray', title: 'Corrected after being sent back', reason: 'The operator corrected this record after it was sent back. Check the change and accept it.' });
      // A clean record may be picked for a random human look
      if (!rows.length && on.spot !== false && b.status !== 'accepted') {
        const pct = rft < (spot.lowRftBelow ?? 95) ? (spot.lowRftPercent ?? 10) : (spot.percent ?? 3);
        if (Math.random() * 100 < pct) rows.push({ book_id: id, check_key: 'spot', flag_type: 'spot', kind: 'rule', tone: 'gray', title: 'Random spot check', reason: 'This clean record was picked at random for a human look. Check it against the book and accept it if it is right.' });
      }
      for (const r of rows) await conn.query('INSERT INTO book_flags SET ?', [r]);
      const ddc = rows.find((r) => r.flag_type === 'ddc');
      if (ddc) {
        await conn.query('INSERT INTO ddc_decisions SET ?', [{
          book_id: id, entered_ddc: ddc.entered_value || '', ai_ddc: ddc.suggested_value || '', ai_alt_ddc: result.suggestion?.alt?.number || null,
          ai_confidence: ddc.confidence, ai_reason: result.suggestion?.reason?.slice(0, 500) || null,
        }]);
      }
      const realFlags = rows.filter((r) => r.flag_type !== 'spot' && r.flag_type !== 'other').length;
      const change = { flag_count: realFlags };
      if (rows.length) Object.assign(change, { status: 'in_review', accepted_by: null, accepted_at: null, right_first_time: null });
      else if (b.status !== 'accepted') Object.assign(change, { status: 'accepted', accepted_by: 'system', accepted_at: new Date(), right_first_time: opts.resubmit ? 0 : 1 });
      await conn.query('UPDATE books SET ? WHERE id = ?', [change, id]);
      if (opts.resubmit) await conn.query("UPDATE send_backs SET status = 'resubmitted', resubmitted_at = UTC_TIMESTAMP() WHERE book_id = ? AND status = 'waiting'", [id]);
    }
    await conn.query('INSERT INTO operator_events SET ?', [{ operator_code: operator, event_type: opts.resubmit ? 'resubmitted' : opts.edit ? 'record_edited' : 'record_saved', detail: String(fields.title || '').slice(0, 255) }]);
    await conn.commit();
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

/** Values of one book for the review screens, keyed by the column used in `books`. */
export const bookFieldValue = (book, key) => book.fields?.[key] ?? '';

/** Column in `books` for a form field key (null for custom fields). */
export const columnOf = (key) => COLUMNS[key] || null;

export { rowToRecord };
