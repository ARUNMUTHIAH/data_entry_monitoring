// Start-up schema migrations. Run once per server start by initDb() in db.js, never from a request handler.
// Every step checks the current schema first, so running it again does nothing. The only destructive step
// (dropping the old review tables) refuses to run unless those tables are empty.

/** Changes made after the first version of the tables. Each step checks first, so it is safe to run every start. */
export async function migrate(c) {
  const has = async (table, column) => {
    const [[r]] = await c.query('SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND (? IS NULL OR COLUMN_NAME = ?)', [table, column, column]);
    return r.n > 0;
  };
  // Accession may be empty ("none yet"), has a prefix/suffix, and its number part is kept for counting
  if (await has('books', null) && !(await has('books', 'accession_no'))) {
    await c.query('ALTER TABLE books MODIFY accession VARCHAR(40) NULL, ADD COLUMN accession_no INT UNSIGNED NULL AFTER accession, ADD KEY ix_books_accno (accession_no)');
    await c.query("UPDATE books SET accession_no = CAST(accession AS UNSIGNED) WHERE accession REGEXP '^[0-9]{1,9}$'");
  }
  if (await has('book_edit_log', null) && !(await has('book_edit_log', 'book_id'))) {
    await c.query('ALTER TABLE book_edit_log ADD COLUMN book_id BIGINT UNSIGNED NULL AFTER id, MODIFY accession VARCHAR(40) NULL, ADD KEY ix_log_book (book_id)');
    await c.query('UPDATE book_edit_log l JOIN books b ON b.accession = l.accession SET l.book_id = b.id');
  }
  if (await has('operator_events', null)) await c.query('ALTER TABLE operator_events MODIFY accession VARCHAR(40) NULL');
  // Auto logout after the screen was left idle is kept on the timeline as its own kind of logout
  {
    const [[et]] = await c.query("SELECT COLUMN_TYPE t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operator_events' AND COLUMN_NAME = 'event_type'");
    if (et && !String(et.t).includes("'idle_logout'")) {
      await c.query("ALTER TABLE operator_events MODIFY event_type ENUM('login','logout','idle_logout','break_start','break_end','idle_start','idle_end','heartbeat','record_saved','record_edited','draft_saved','resubmitted') NOT NULL");
    }
  }
  // Review tables now point to books by id. They were not used before this change; rebuild them only while empty.
  const old = [];
  for (const t of ['reviews', 'send_backs', 'ddc_decisions', 'book_flags']) if (await has(t, 'accession')) old.push(t);
  if (old.length) {
    for (const t of old) {
      const [[r]] = await c.query('SELECT COUNT(*) n FROM ??', [t]);
      if (r.n > 0) throw new Error(`Table ${t} has data in the old layout. Move it to book_id by hand before starting.`);
    }
    await c.query('DROP VIEW IF EXISTS v_review_queue');
    for (const t of ['reviews', 'send_backs', 'ddc_decisions', 'book_flags']) if (old.includes(t)) await c.query('DROP TABLE ??', [t]);
  }
}

/**
 * Changes that need the tables of schema.sql (contractors) to exist first. Safe to run every start.
 * - operators: work basis (through a contractor / own contract / staff) and own pay terms
 * - attendance_days: last keyboard / mouse activity, for the automatic break
 * - settings: full / half day hours for day rates; no lunch time and no auto break
 */
export async function migrateAfter(c) {
  const has = async (table, column) => {
    const [[r]] = await c.query('SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return r.n > 0;
  };
  if (!(await has('operators', 'engagement'))) {
    await c.query(`ALTER TABLE operators
      ADD COLUMN engagement ENUM('contractor','freelance','staff') NOT NULL DEFAULT 'contractor',
      ADD COLUMN contractor_id INT UNSIGNED NULL,
      ADD COLUMN pay_type ENUM('per_book','per_day','per_hour') NULL,
      ADD COLUMN pay_rate DECIMAL(10,2) NULL,
      ADD CONSTRAINT fk_operators_contractor FOREIGN KEY (contractor_id) REFERENCES contractors (id)`);
  }
  // Project-based pay (a fixed amount for the whole project) and the contractor's details
  const [[pt]] = await c.query("SELECT COLUMN_TYPE t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operators' AND COLUMN_NAME = 'pay_type'");
  if (pt && !String(pt.t).includes("'project'")) {
    await c.query("ALTER TABLE operators MODIFY pay_type ENUM('per_book','per_day','per_hour','project') NULL");
    await c.query("ALTER TABLE contractors MODIFY pay_type ENUM('per_book','per_day','per_hour','project') NOT NULL DEFAULT 'per_book'");
  }
  if (!(await has('contractors', 'company'))) {
    await c.query(`ALTER TABLE contractors
      ADD COLUMN company VARCHAR(150) NULL AFTER phone, ADD COLUMN email VARCHAR(150) NULL AFTER company,
      ADD COLUMN address VARCHAR(400) NULL AFTER email, ADD COLUMN gstin VARCHAR(15) NULL AFTER address,
      ADD COLUMN pan VARCHAR(10) NULL AFTER gstin, ADD COLUMN bank_account VARCHAR(30) NULL AFTER pan, ADD COLUMN ifsc VARCHAR(11) NULL AFTER bank_account`);
  }
  // Referred by office staff, and the work a person does (data entry / RFID tagging / both)
  const [[eg]] = await c.query("SELECT COLUMN_TYPE t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operators' AND COLUMN_NAME = 'engagement'");
  if (eg && !String(eg.t).includes("'referral'")) await c.query("ALTER TABLE operators MODIFY engagement ENUM('contractor','referral','freelance','staff') NOT NULL DEFAULT 'contractor'");
  if (!(await has('operators', 'referred_by'))) {
    await c.query("ALTER TABLE operators ADD COLUMN referred_by VARCHAR(255) NULL AFTER contractor_id, ADD COLUMN work_role ENUM('entry','tagging','both') NOT NULL DEFAULT 'entry' AFTER referred_by");
  }
  // More than one office staff member can refer a person ("Priya; Arun"), so the column holds more
  {
    const [[rb]] = await c.query("SELECT CHARACTER_MAXIMUM_LENGTH len FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operators' AND COLUMN_NAME = 'referred_by'");
    if (rb && Number(rb.len) < 255) await c.query('ALTER TABLE operators MODIFY referred_by VARCHAR(255) NULL');
  }
  // Book cover images (book_images is created by schema.sql)
  if (!(await has('books', 'cover_image_id'))) {
    await c.query('ALTER TABLE books ADD COLUMN cover_image_id BIGINT UNSIGNED NULL AFTER supplier, ADD CONSTRAINT fk_books_cover FOREIGN KEY (cover_image_id) REFERENCES book_images (id)');
  }
  if (!(await has('book_drafts', 'cover_image_id'))) await c.query('ALTER TABLE book_drafts ADD COLUMN cover_image_id BIGINT UNSIGNED NULL AFTER spell_ignore');
  // Classification scheme of the class number (DDC, LCC, UDC, CC)
  if (!(await has('books', 'class_scheme'))) {
    await c.query("ALTER TABLE books ADD COLUMN class_scheme VARCHAR(5) NULL AFTER keywords");
  }
  // Physical copy: with / without CD, CD number, damaged, withdrawn
  if (!(await has('books', 'has_cd'))) {
    await c.query(`ALTER TABLE books
      ADD COLUMN has_cd TINYINT(1) NULL AFTER supplier, ADD COLUMN cd_number VARCHAR(60) NULL AFTER has_cd,
      ADD COLUMN is_damaged TINYINT(1) NULL AFTER cd_number, ADD COLUMN is_withdrawn TINYINT(1) NULL AFTER is_damaged`);
  }
  // Operator address (optional), and contractor photos (optional; an operator's photo is in user_documents, doc_type 'photo')
  if (!(await has('operators', 'address'))) await c.query('ALTER TABLE operators ADD COLUMN address VARCHAR(400) NULL');
  await c.query(`CREATE TABLE IF NOT EXISTS contractor_photos (
    contractor_id INT UNSIGNED NOT NULL PRIMARY KEY,
    mime_type     VARCHAR(40)  NOT NULL,
    size_bytes    INT UNSIGNED NOT NULL,
    data          MEDIUMBLOB   NOT NULL,
    uploaded_by   VARCHAR(20)  NULL,
    uploaded_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_contractor_photo FOREIGN KEY (contractor_id) REFERENCES contractors (id) ON DELETE CASCADE
  )`);
  if (!(await has('attendance_days', 'last_active_at'))) {
    await c.query('ALTER TABLE attendance_days ADD COLUMN last_active_at DATETIME NULL AFTER idle_seconds');
  }
  // Application settings (auto logout, backups) and the last activity of each login (auto logout when idle)
  await c.query(`CREATE TABLE IF NOT EXISTS app_settings (
    setting_key VARCHAR(40) NOT NULL PRIMARY KEY,
    value       JSON        NOT NULL,
    updated_by  VARCHAR(20) NULL,
    updated_at  DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  if (!(await has('user_sessions', 'last_seen_at'))) {
    await c.query('ALTER TABLE user_sessions ADD COLUMN last_seen_at DATETIME NULL AFTER expires_at');
  }
  // RFID tag writing is given per operator login (only people with a reader on their PC), not to everyone.
  // Carried over once: if it was on for everyone (old form setting), every operator keeps it.
  if (!(await has('operators', 'tag_writing'))) {
    await c.query('ALTER TABLE operators ADD COLUMN tag_writing TINYINT(1) NOT NULL DEFAULT 0 AFTER work_role');
    const [[fc]] = await c.query('SELECT config FROM form_config WHERE id = 1').catch(() => [[null]]);
    let wasOn = false;
    try { wasOn = !!fc && (typeof fc.config === 'string' ? JSON.parse(fc.config) : fc.config)?.tagWriting === true; } catch { /* unreadable: leave off */ }
    if (wasOn) await c.query('UPDATE operators SET tag_writing = 1');
  }
  // Email reports: the receivers' email addresses, kept with the Gmail sender
  if (!(await has('email_settings', 'receivers'))) {
    await c.query('ALTER TABLE email_settings ADD COLUMN receivers VARCHAR(2000) NULL AFTER from_email');
  }
  const [[p]] = await c.query('SELECT COUNT(*) n FROM projects WHERE id = 1');
  if (p.n) {
    // No lunch time and no auto break: breaks are only the ones the operator takes ("Take a break", then resume)
    await c.query("DELETE FROM settings WHERE project_id = 1 AND setting_key = 'idle'");
    await c.query('UPDATE shifts SET lunch_start = NULL, lunch_end = NULL WHERE project_id = 1 AND (lunch_start IS NOT NULL OR lunch_end IS NOT NULL)');
    const [[br]] = await c.query("SELECT value FROM settings WHERE project_id = 1 AND setting_key = 'break'");
    if (br && String(br.value).includes('+')) {
      const total = String(br.value).split('+').reduce((a, x) => a + (parseInt(x, 10) || 0), 0) || 45;
      await c.query("UPDATE settings SET value = ?, sub = 'minutes, longest break before an alert' WHERE project_id = 1 AND setting_key = 'break'", [String(total)]);
    }
    await c.query("UPDATE settings SET sub = 'books an hour' WHERE project_id = 1 AND setting_key = 'hourly' AND sub = 'half in the lunch hour'");
    await c.query(`INSERT IGNORE INTO settings (project_id, setting_key, label, sub, value, value_type, sort_order) VALUES
      (1, 'full_day_hours', 'Full day (day rate) from', 'working hours', '6', 'number', 6),
      (1, 'half_day_hours', 'Half day (day rate) from', 'working hours', '3', 'number', 7)`);
  }
}
