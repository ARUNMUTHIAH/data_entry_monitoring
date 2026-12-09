-- =====================================================================================
-- 2CQR Library Data Entry Monitor : full database structure (MySQL 8)
-- Run once:  mysql -h <host> -u <user> -p < schema.sql
-- Safe to run again: every statement is CREATE ... IF NOT EXISTS / INSERT IGNORE / CREATE OR REPLACE VIEW.
-- The server runs this file itself on start.
--
-- Modules and their tables
--   1  Project, users, login        projects, users, contractors, operators, computers, user_documents, user_sessions, login_otps
--   2  Shift and attendance         shifts, attendance_days, activity_segments, operator_events
--   3  Book records (F3)            books, book_drafts, accession_counter, book_edit_log, form_config
--   4  Checks and review (A5, F4)   quality_checks, book_flags, reviews, send_backs
--   5  DDC check (A6)               ddc_classes, ddc_decisions
--   6  Name lists and spelling      approved_publishers, approved_authors, spelling_corrections,
--                                   spelling_accepted_words, isbn_lookup_cache, suppliers, purchase_bills
--   7  Export to SOUL (A8)          export_batches, export_columns
--   8  Contractor payment (A9)      payment_claims, payment_adjustments
--   9  Settings (A10)               settings, score_weights
--  10  Alerts and audit             alerts, audit_log
--  11  Reports (views)              v_operator_daily, v_hourly_output, v_review_queue, v_flags_by_check,
--                                   v_pipeline, v_ddc_by_class, v_payment_by_operator, v_attendance_month
-- =====================================================================================

CREATE DATABASE IF NOT EXISTS data_entry_monitor
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

USE data_entry_monitor;

-- =====================================================================================
-- 1. PROJECT, USERS, LOGIN
-- =====================================================================================

-- One cataloguing contract (e.g. 40,000 books for one institute library in 60 days)
CREATE TABLE IF NOT EXISTS projects (
  id               INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name             VARCHAR(150) NOT NULL,                 -- [Institute] Central Library
  institute        VARCHAR(200) NULL,
  contractor_name  VARCHAR(150) NULL,                     -- Imran Mirza
  start_date       DATE         NULL,
  length_days      SMALLINT UNSIGNED NULL,                -- 60
  total_books      INT UNSIGNED NULL,                     -- 40000
  rate_per_record  DECIMAL(8,2) NOT NULL DEFAULT 0,       -- ₹12 paid per accepted record
  tds_percent      DECIMAL(5,2) NOT NULL DEFAULT 1.00,
  status           ENUM('planned','running','closed') NOT NULL DEFAULT 'running',
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       DATETIME NULL ON UPDATE CURRENT_TIMESTAMP
);

-- Everyone who logs in. `code` is the ID shown in the app (AD-01, OP-04) and is used as the key in other tables.
CREATE TABLE IF NOT EXISTS users (
  id             INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code           VARCHAR(20)  NOT NULL,
  username       VARCHAR(60)  NULL,
  password_hash  VARCHAR(255) NULL,                       -- scrypt$<salt>$<hash>; never store plain passwords
  role           ENUM('admin','operator','reviewer','librarian') NOT NULL,
  full_name      VARCHAR(120) NOT NULL,
  initials       VARCHAR(4)   NULL,
  title          VARCHAR(120) NULL,                       -- "Admin, Chennai"
  phone          VARCHAR(20)  NULL,
  email          VARCHAR(150) NULL,
  status         ENUM('pending','active','disabled') NOT NULL DEFAULT 'pending',
  approved_by    VARCHAR(20)  NULL,                       -- written approval (clause 71) before a login is issued
  approved_at    DATETIME     NULL,
  last_login_at  DATETIME     NULL,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME NULL ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_users_code (code),
  UNIQUE KEY uq_users_username (username)
);

-- Registered site computers. Operators may log in only from these.
CREATE TABLE IF NOT EXISTS computers (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  project_id      INT UNSIGNED NOT NULL,
  code            VARCHAR(30)  NOT NULL,                  -- SITE-PC-04
  mac_address     VARCHAR(30)  NULL,
  ip_address      VARCHAR(45)  NULL,
  rfid_pad_serial VARCHAR(60)  NULL,
  status          ENUM('active','retired') NOT NULL DEFAULT 'active',
  created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_computers_code (code),
  CONSTRAINT fk_computers_project FOREIGN KEY (project_id) REFERENCES projects (id)
);

-- Contractors (agencies) who supply operators. Each has its own pay terms:
--   per_book  rupees for each accepted book (e.g. 0.50)
--   per_day   rupees for each day worked (full day / half day from Settings)
--   per_hour  rupees for each working hour (break and auto break not counted)
--   project   a fixed amount for the whole project
CREATE TABLE IF NOT EXISTS contractors (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  project_id   INT UNSIGNED NOT NULL DEFAULT 1,
  name         VARCHAR(150) NOT NULL,
  phone        VARCHAR(20)  NULL,
  company      VARCHAR(150) NULL,
  email        VARCHAR(150) NULL,
  address      VARCHAR(400) NULL,
  gstin        VARCHAR(15)  NULL,
  pan          VARCHAR(10)  NULL,
  bank_account VARCHAR(30)  NULL,
  ifsc         VARCHAR(11)  NULL,
  pay_type     ENUM('per_book','per_day','per_hour','project') NOT NULL DEFAULT 'per_book',
  pay_rate     DECIMAL(10,2) NOT NULL DEFAULT 0,
  notes        VARCHAR(300) NULL,
  status       ENUM('active','inactive') NOT NULL DEFAULT 'active',
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME NULL ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_contractors_name (project_id, name),
  CONSTRAINT fk_contractors_project FOREIGN KEY (project_id) REFERENCES projects (id)
);

-- Operator details on top of `users`
--   engagement  contractor = referred by a contractor (contractor_id), referral = referred by office staff (referred_by),
--               freelance = own contract, staff = company staff (on the payroll)
--   work_role   entry = book data entry, tagging = RFID tagging, both
--   pay_type / pay_rate  this person's own terms; NULL = use the contractor's terms
CREATE TABLE IF NOT EXISTS operators (
  user_code      VARCHAR(20)  NOT NULL PRIMARY KEY,
  project_id     INT UNSIGNED NOT NULL,
  computer_id    INT UNSIGNED NULL,
  daily_target   SMALLINT UNSIGNED NULL,                  -- NULL = use the project setting
  approval_ref   VARCHAR(100) NULL,                       -- letter / clause 71 reference
  joined_on      DATE NULL,
  left_on        DATE NULL,
  engagement     ENUM('contractor','referral','freelance','staff') NOT NULL DEFAULT 'contractor',
  contractor_id  INT UNSIGNED NULL,
  referred_by    VARCHAR(255) NULL,                       -- office staff who referred this person ("Priya; Arun")
  work_role      ENUM('entry','tagging','both') NOT NULL DEFAULT 'entry',
  tag_writing    TINYINT(1)   NOT NULL DEFAULT 0,          -- may write accession numbers to RFID tags (has a reader)
  pay_type       ENUM('per_book','per_day','per_hour','project') NULL,
  pay_rate       DECIMAL(10,2) NULL,
  CONSTRAINT fk_operators_user       FOREIGN KEY (user_code)     REFERENCES users (code) ON UPDATE CASCADE,
  CONSTRAINT fk_operators_project    FOREIGN KEY (project_id)    REFERENCES projects (id),
  CONSTRAINT fk_operators_computer   FOREIGN KEY (computer_id)   REFERENCES computers (id),
  CONSTRAINT fk_operators_contractor FOREIGN KEY (contractor_id) REFERENCES contractors (id)
);

-- Documents kept for a user, e.g. the operator's address proof (photo or PDF, up to 5 MB)
CREATE TABLE IF NOT EXISTS user_documents (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_code    VARCHAR(20)  NOT NULL,
  doc_type     VARCHAR(30)  NOT NULL,                     -- address_proof
  file_name    VARCHAR(200) NOT NULL,
  mime_type    VARCHAR(80)  NOT NULL,
  size_bytes   INT UNSIGNED NOT NULL,
  data         MEDIUMBLOB   NOT NULL,
  uploaded_by  VARCHAR(20)  NULL,
  uploaded_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_user_doc (user_code, doc_type),
  CONSTRAINT fk_docs_user FOREIGN KEY (user_code) REFERENCES users (code) ON UPDATE CASCADE ON DELETE CASCADE
);

-- Login sessions (bearer tokens are stored hashed)
CREATE TABLE IF NOT EXISTS user_sessions (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_code    VARCHAR(20) NOT NULL,
  token_hash   CHAR(64)    NOT NULL,                      -- SHA-256 of the token
  computer_id  INT UNSIGNED NULL,
  ip_address   VARCHAR(45) NULL,
  user_agent   VARCHAR(255) NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at   DATETIME NOT NULL,
  last_seen_at DATETIME NULL,                             -- last request; a login idle longer than the auto logout time ends
  revoked_at   DATETIME NULL,
  UNIQUE KEY uq_sessions_token (token_hash),
  KEY ix_sessions_user (user_code),
  CONSTRAINT fk_sessions_user     FOREIGN KEY (user_code)   REFERENCES users (code) ON UPDATE CASCADE,
  CONSTRAINT fk_sessions_computer FOREIGN KEY (computer_id) REFERENCES computers (id)
);

-- One-time passwords for login
CREATE TABLE IF NOT EXISTS login_otps (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_code   VARCHAR(20) NOT NULL,
  code_hash   CHAR(64)    NOT NULL,
  sent_to     VARCHAR(150) NULL,
  expires_at  DATETIME NOT NULL,
  used_at     DATETIME NULL,
  attempts    TINYINT UNSIGNED NOT NULL DEFAULT 0,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_otps_user (user_code),
  CONSTRAINT fk_otps_user FOREIGN KEY (user_code) REFERENCES users (code) ON UPDATE CASCADE
);

-- =====================================================================================
-- 2. SHIFT AND ATTENDANCE  (F1 login, F2 my day, F5 end shift, A2 live floor, A4 attendance)
-- =====================================================================================

CREATE TABLE IF NOT EXISTS shifts (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  project_id      INT UNSIGNED NOT NULL,
  name            VARCHAR(60) NOT NULL DEFAULT 'Day shift',
  start_time      TIME NOT NULL,                          -- 09:00
  end_time        TIME NOT NULL,                          -- 17:30
  late_after      TIME NOT NULL,                          -- 09:30
  lunch_start     TIME NULL,                              -- 13:00
  lunch_end       TIME NULL,                              -- 13:30
  break_minutes   SMALLINT UNSIGNED NOT NULL DEFAULT 15,  -- extra break allowance
  idle_minutes    SMALLINT UNSIGNED NOT NULL DEFAULT 10,  -- no typing for this long = idle
  work_days       SET('Mon','Tue','Wed','Thu','Fri','Sat','Sun') NOT NULL DEFAULT 'Mon,Tue,Wed,Thu,Fri,Sat',
  CONSTRAINT fk_shifts_project FOREIGN KEY (project_id) REFERENCES projects (id)
);

-- One row per operator per working day
CREATE TABLE IF NOT EXISTS attendance_days (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  operator_code     VARCHAR(20) NOT NULL,
  work_date         DATE        NOT NULL,
  shift_id          INT UNSIGNED NULL,
  computer_id       INT UNSIGNED NULL,
  login_at          DATETIME NULL,
  logout_at         DATETIME NULL,
  late_minutes      SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  left_early        TINYINT(1) NOT NULL DEFAULT 0,
  entering_seconds  INT UNSIGNED NOT NULL DEFAULT 0,      -- kept up to date from activity_segments
  break_seconds     INT UNSIGNED NOT NULL DEFAULT 0,
  idle_seconds      INT UNSIGNED NOT NULL DEFAULT 0,      -- auto break: no keyboard or mouse for the idle limit
  last_active_at    DATETIME NULL,                        -- last keyboard / mouse activity reported by the operator screen
  end_note          VARCHAR(500) NULL,                    -- note written at End shift
  status            ENUM('present','absent','leave','holiday') NOT NULL DEFAULT 'present',
  UNIQUE KEY uq_attendance_day (operator_code, work_date),
  KEY ix_attendance_date (work_date),
  CONSTRAINT fk_attendance_operator FOREIGN KEY (operator_code) REFERENCES users (code) ON UPDATE CASCADE,
  CONSTRAINT fk_attendance_shift    FOREIGN KEY (shift_id)      REFERENCES shifts (id),
  CONSTRAINT fk_attendance_computer FOREIGN KEY (computer_id)   REFERENCES computers (id)
);

-- The day timeline. entering = working; break / lunch = "Take a break";
-- idle = auto break (no keyboard or mouse for the idle limit, counted as break, not as working time)
CREATE TABLE IF NOT EXISTS activity_segments (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  attendance_id  BIGINT UNSIGNED NOT NULL,
  kind           ENUM('entering','break','lunch','idle','away') NOT NULL,
  started_at     DATETIME NOT NULL,
  ended_at       DATETIME NULL,                           -- NULL = still going on
  KEY ix_segments_attendance (attendance_id, started_at),
  CONSTRAINT fk_segments_attendance FOREIGN KEY (attendance_id) REFERENCES attendance_days (id) ON DELETE CASCADE
);

-- Raw events from the operator screen (live floor feed, "saved 2 min ago", idle detection)
CREATE TABLE IF NOT EXISTS operator_events (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  operator_code  VARCHAR(20) NOT NULL,
  event_type     ENUM('login','logout','idle_logout','break_start','break_end','idle_start','idle_end','heartbeat','record_saved','record_edited','draft_saved','resubmitted') NOT NULL,
  accession      VARCHAR(40) NULL,
  detail         VARCHAR(255) NULL,                       -- e.g. title being typed
  occurred_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_events_operator_time (operator_code, occurred_at),
  KEY ix_events_time (occurred_at),
  CONSTRAINT fk_events_operator FOREIGN KEY (operator_code) REFERENCES users (code) ON UPDATE CASCADE
);

-- =====================================================================================
-- 7 (needed first). EXPORT BATCHES  (books point to the batch they were exported in)
-- =====================================================================================

CREATE TABLE IF NOT EXISTS export_batches (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  project_id      INT UNSIGNED NOT NULL,
  code            VARCHAR(30)  NOT NULL,                  -- Batch 03
  covers_from     DATE NULL,
  covers_to       DATE NULL,
  record_count    INT UNSIGNED NOT NULL DEFAULT 0,
  status          ENUM('open','validated','exported','loaded','rejected') NOT NULL DEFAULT 'open',
  validation      JSON NULL,                              -- [{ok:true,text:"No duplicate accession numbers"}, ...]
  file_format     ENUM('xlsx','csv','marc') NULL,
  file_name       VARCHAR(200) NULL,
  exported_by     VARCHAR(20) NULL,
  exported_at     DATETIME NULL,
  loaded_at       DATETIME NULL,                          -- confirmed loaded into SOUL
  created_at      DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_batches_code (project_id, code),
  CONSTRAINT fk_batches_project FOREIGN KEY (project_id) REFERENCES projects (id)
);

-- =====================================================================================
-- 3. BOOK RECORDS  (F3 new record, My records, edit)
-- =====================================================================================

-- Book cover images: found by the ISBN lookup or uploaded / photographed by the operator. Copies share one image.
CREATE TABLE IF NOT EXISTS book_images (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  isbn13       CHAR(13)     NULL,
  mime_type    VARCHAR(40)  NOT NULL,
  size_bytes   INT UNSIGNED NOT NULL,
  data         MEDIUMBLOB   NOT NULL,
  source       ENUM('lookup','upload') NOT NULL,             -- lookup = Open Library / Google Books, upload = the operator's photo
  source_url   VARCHAR(500) NULL,
  uploaded_by  VARCHAR(20)  NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_images_isbn (isbn13)
);

-- One row per physical book (copy). Quantity 4 saves 4 rows with consecutive accession numbers and the same batch_id.
CREATE TABLE IF NOT EXISTS books (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  project_id          INT UNSIGNED NOT NULL DEFAULT 1,
  accession           VARCHAR(40)  NULL,                  -- prefix + number + suffix (LIB/073453/2026); NULL = none yet
  accession_no        INT UNSIGNED NULL,                  -- the number part (73453); NULL for free-text or no accession
  batch_id            VARCHAR(20)  NULL,                  -- B-073453 when several copies were saved together
  copy_no             SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  copies              SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  rfid                VARCHAR(64)  NULL,
  isbn                VARCHAR(20)  NULL,
  isbn13              CHAR(13)     NULL,
  language            VARCHAR(40)  NULL,
  title               VARCHAR(500) NULL,
  subtitle            VARCHAR(500) NULL,
  edition             VARCHAR(40)  NULL,
  author              VARCHAR(255) NULL,
  other_authors       VARCHAR(500) NULL,
  publisher           VARCHAR(255) NULL,
  place               VARCHAR(255) NULL,
  pub_year            VARCHAR(10)  NULL,
  pages               VARCHAR(60)  NULL,
  series              VARCHAR(255) NULL,
  price               VARCHAR(40)  NULL,
  keywords            VARCHAR(1000) NULL,
  class_scheme        VARCHAR(5)   NULL,                  -- DDC | LCC | UDC | CC (the class number below is in this scheme)
  ddc                 VARCHAR(40)  NULL,                  -- the class number (DDC by default)
  book_number         VARCHAR(20)  NULL,
  call_number         VARCHAR(80)  NULL,
  supplier            VARCHAR(255) NULL,
  has_cd              TINYINT(1)   NULL,                  -- 1 = comes with a CD
  cd_number           VARCHAR(60)  NULL,
  is_damaged          TINYINT(1)   NULL,
  is_withdrawn        TINYINT(1)   NULL,
  cover_image_id      BIGINT UNSIGNED NULL,               -- book_images.id
  custom_fields       JSON         NULL,                  -- fields the admin added in Settings > New record form
  spell_ignore        JSON         NULL,
  result_label        VARCHAR(80)  NULL,                  -- result of the checks when saved
  result_tone         VARCHAR(10)  NULL,
  flag_count          SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  status              ENUM('entered','in_review','sent_back','accepted','exported','loaded') NOT NULL DEFAULT 'entered',
  right_first_time    TINYINT(1) NULL,                    -- 1 = accepted with no correction
  accepted_by         VARCHAR(20)  NULL,
  accepted_at         DATETIME     NULL,
  export_batch_id     INT UNSIGNED NULL,
  -- Physical processing (Overview > pipeline)
  rfid_pasted_at      DATETIME NULL,
  rfid_programmed_at  DATETIME NULL,
  rfid_verified_at    DATETIME NULL,                      -- tag read back OK
  shelved_at          DATETIME NULL,
  operator_id         VARCHAR(20)  NOT NULL,
  created_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          DATETIME NULL ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_books_accession (accession),
  UNIQUE KEY uq_books_rfid (rfid),
  KEY ix_books_accno (accession_no),
  KEY ix_books_isbn13 (isbn13),
  KEY ix_books_batch (batch_id),
  KEY ix_books_operator (operator_id, created_at),
  KEY ix_books_status (status),
  KEY ix_books_created (created_at),
  KEY ix_books_title (title(100)),
  CONSTRAINT fk_books_project  FOREIGN KEY (project_id)      REFERENCES projects (id),
  CONSTRAINT fk_books_operator FOREIGN KEY (operator_id)     REFERENCES users (code) ON UPDATE CASCADE,
  CONSTRAINT fk_books_export   FOREIGN KEY (export_batch_id) REFERENCES export_batches (id),
  CONSTRAINT fk_books_cover    FOREIGN KEY (cover_image_id)  REFERENCES book_images (id)
);

-- Unfinished records. A draft takes no accession number until it is saved.
CREATE TABLE IF NOT EXISTS book_drafts (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  operator_id  VARCHAR(20) NOT NULL,
  copies       SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  fields       JSON        NOT NULL,
  spell_ignore JSON        NULL,
  cover_image_id BIGINT UNSIGNED NULL,
  created_at   DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   DATETIME    NULL ON UPDATE CURRENT_TIMESTAMP,
  KEY ix_drafts_operator (operator_id),
  CONSTRAINT fk_drafts_operator FOREIGN KEY (operator_id) REFERENCES users (code) ON UPDATE CASCADE
);

-- Next accession number (the number part). Reserved with SELECT ... FOR UPDATE so two computers never get the same number.
-- A number typed by hand moves this past it. Prefix, suffix and digits are in form_config (config.accession).
CREATE TABLE IF NOT EXISTS accession_counter (
  id          TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  next_value  INT UNSIGNED NOT NULL,
  pad_length  TINYINT UNSIGNED NOT NULL DEFAULT 6
);

-- Every change to a book record: who, when, before and after
CREATE TABLE IF NOT EXISTS book_edit_log (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  book_id     BIGINT UNSIGNED NULL,
  accession   VARCHAR(40) NULL,                           -- accession at the time of the change
  action      VARCHAR(12) NOT NULL,                       -- create | update | resubmit | review
  changed_by  VARCHAR(20) NOT NULL,
  changed_at  DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  old_values  JSON        NULL,
  new_values  JSON        NULL,
  KEY ix_log_book (book_id),
  KEY ix_log_accession (accession),
  KEY ix_log_user (changed_by, changed_at)
);

-- The admin's layout of the New record form (one row, id = 1)
CREATE TABLE IF NOT EXISTS form_config (
  id          TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  config      JSON        NOT NULL,
  version     INT UNSIGNED NOT NULL DEFAULT 1,
  updated_by  VARCHAR(80) NULL,
  updated_at  DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- =====================================================================================
-- 4. CHECKS, REVIEW QUEUE, SENT BACK  (A5 review queue, F4 sent back to me, A7 data quality)
-- =====================================================================================

-- The checks the admin can switch on and off (Settings > Checks)
CREATE TABLE IF NOT EXISTS quality_checks (
  check_key    VARCHAR(20)  NOT NULL PRIMARY KEY,         -- isbn, empty, dup, spell, ddc, spot, selfie
  label        VARCHAR(80)  NOT NULL,
  description  VARCHAR(200) NULL,
  kind         ENUM('rule','ai') NOT NULL DEFAULT 'rule',
  enabled      TINYINT(1)   NOT NULL DEFAULT 1,
  params       JSON         NULL,                         -- e.g. {"spotPercent":3,"spotPercentLowRft":10}
  sort_order   TINYINT UNSIGNED NOT NULL DEFAULT 0,
  updated_by   VARCHAR(20)  NULL,
  updated_at   DATETIME NULL ON UPDATE CURRENT_TIMESTAMP
);

-- Each problem a check found on a record. Open flags make up the review queue.
CREATE TABLE IF NOT EXISTS book_flags (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  book_id          BIGINT UNSIGNED NOT NULL,
  check_key        VARCHAR(20)  NULL,
  flag_type        ENUM('spelling','ddc','empty','isbn','format','duplicate','spot','other') NOT NULL,
  kind             ENUM('rule','ai') NOT NULL DEFAULT 'rule',
  tone             ENUM('red','amber','gray') NOT NULL DEFAULT 'amber',
  field_key        VARCHAR(40)  NULL,                     -- which field is in doubt
  title            VARCHAR(200) NOT NULL,                 -- "ISBN fails its check digit"
  reason           TEXT         NULL,                     -- explanation shown to the reviewer
  entered_value    VARCHAR(500) NULL,
  suggested_value  VARCHAR(500) NULL,
  confidence       ENUM('high','medium','low') NULL,
  status           ENUM('open','accepted','fixed','sent_back','dismissed') NOT NULL DEFAULT 'open',
  resolved_by      VARCHAR(20)  NULL,
  resolved_at      DATETIME     NULL,
  created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_flags_status_type (status, flag_type),
  KEY ix_flags_book (book_id),
  KEY ix_flags_created (created_at),
  CONSTRAINT fk_flags_book  FOREIGN KEY (book_id) REFERENCES books (id) ON DELETE CASCADE,
  CONSTRAINT fk_flags_check FOREIGN KEY (check_key) REFERENCES quality_checks (check_key)
);

-- Reviewer decisions (accept as entered, accept the suggestion, edit, send back)
CREATE TABLE IF NOT EXISTS reviews (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  book_id       BIGINT UNSIGNED NOT NULL,
  flag_id       BIGINT UNSIGNED NULL,
  reviewer      VARCHAR(20) NOT NULL,
  decision      ENUM('accept','accept_suggestion','edit','send_back') NOT NULL,
  note          VARCHAR(1000) NULL,
  is_spot_check TINYINT(1) NOT NULL DEFAULT 0,
  decided_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_reviews_book (book_id),
  KEY ix_reviews_reviewer (reviewer, decided_at),
  CONSTRAINT fk_reviews_book     FOREIGN KEY (book_id)   REFERENCES books (id) ON DELETE CASCADE,
  CONSTRAINT fk_reviews_flag     FOREIGN KEY (flag_id)   REFERENCES book_flags (id) ON DELETE SET NULL,
  CONSTRAINT fk_reviews_reviewer FOREIGN KEY (reviewer)  REFERENCES users (code) ON UPDATE CASCADE
);

-- Records sent back to the operator ("Sent back to me")
CREATE TABLE IF NOT EXISTS send_backs (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  book_id         BIGINT UNSIGNED NOT NULL,
  flag_id         BIGINT UNSIGNED NULL,
  operator_code   VARCHAR(20) NOT NULL,                   -- who must fix it
  sent_by         VARCHAR(20) NOT NULL,
  note            VARCHAR(1000) NOT NULL,                 -- reviewer's message
  original_values JSON NULL,                              -- the values that were wrong
  sent_at         DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resubmitted_at  DATETIME NULL,
  status          ENUM('waiting','resubmitted','closed') NOT NULL DEFAULT 'waiting',
  KEY ix_sendbacks_operator (operator_code, status),
  CONSTRAINT fk_sendbacks_book     FOREIGN KEY (book_id)       REFERENCES books (id) ON DELETE CASCADE,
  CONSTRAINT fk_sendbacks_flag     FOREIGN KEY (flag_id)       REFERENCES book_flags (id) ON DELETE SET NULL,
  CONSTRAINT fk_sendbacks_operator FOREIGN KEY (operator_code) REFERENCES users (code) ON UPDATE CASCADE,
  CONSTRAINT fk_sendbacks_sender   FOREIGN KEY (sent_by)       REFERENCES users (code) ON UPDATE CASCADE
);

-- =====================================================================================
-- 5. DDC CLASSIFICATION CHECK  (A6)
-- =====================================================================================

CREATE TABLE IF NOT EXISTS ddc_classes (
  code    VARCHAR(20)  NOT NULL PRIMARY KEY,              -- 000, 005.133, 620.00151
  label   VARCHAR(150) NOT NULL,
  level   TINYINT UNSIGNED NOT NULL DEFAULT 1             -- 1 = main class (000..900), 2+ = finer numbers
);

-- Records where the operator's DDC differs from the AI suggestion; a librarian decides
CREATE TABLE IF NOT EXISTS ddc_decisions (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  book_id        BIGINT UNSIGNED NOT NULL,
  entered_ddc    VARCHAR(40) NOT NULL,
  ai_ddc         VARCHAR(40) NOT NULL,
  ai_alt_ddc     VARCHAR(40) NULL,
  ai_confidence  ENUM('high','medium','low') NULL,
  ai_reason      VARCHAR(500) NULL,
  status         ENUM('waiting','decided') NOT NULL DEFAULT 'waiting',
  choice         ENUM('operator','ai','other') NULL,      -- who was right
  final_ddc      VARCHAR(40) NULL,
  decided_by     VARCHAR(20) NULL,
  decided_at     DATETIME NULL,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_ddc_status (status),
  CONSTRAINT fk_ddc_book FOREIGN KEY (book_id) REFERENCES books (id) ON DELETE CASCADE
);

-- =====================================================================================
-- 6. NAME LISTS, SPELLING, ISBN LOOKUP, SUPPLIERS
-- =====================================================================================

CREATE TABLE IF NOT EXISTS approved_publishers (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name         VARCHAR(255) NOT NULL,
  place        VARCHAR(150) NULL,
  status       ENUM('approved','pending','rejected') NOT NULL DEFAULT 'approved',
  added_by     VARCHAR(20) NULL,
  approved_by  VARCHAR(20) NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_publishers_name (name)
);

CREATE TABLE IF NOT EXISTS approved_authors (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name         VARCHAR(255) NOT NULL,                     -- surname first: "Kernighan, Brian W."
  status       ENUM('approved','pending','rejected') NOT NULL DEFAULT 'approved',
  added_by     VARCHAR(20) NULL,
  approved_by  VARCHAR(20) NULL,
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_authors_name (name)
);

-- Common misspellings with their fix (programing -> Programming)
CREATE TABLE IF NOT EXISTS spelling_corrections (
  wrong    VARCHAR(80) NOT NULL PRIMARY KEY,
  correct  VARCHAR(80) NOT NULL
);

-- Words the spell check must accept (names, local places, subject terms)
CREATE TABLE IF NOT EXISTS spelling_accepted_words (
  word        VARCHAR(80) NOT NULL PRIMARY KEY,
  added_by    VARCHAR(20) NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Book details already fetched for an ISBN (Open Library / Google Books), so each ISBN is looked up once
CREATE TABLE IF NOT EXISTS isbn_lookup_cache (
  isbn13      CHAR(13)    NOT NULL PRIMARY KEY,
  found       TINYINT(1)  NOT NULL,
  source      VARCHAR(40) NULL,
  data        JSON        NULL,
  fetched_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS suppliers (
  id          INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(200) NOT NULL,
  city        VARCHAR(100) NULL,
  gstin       VARCHAR(20)  NULL,
  UNIQUE KEY uq_suppliers_name (name)
);

-- The library's purchase register (fills "Supplier and bill number")
CREATE TABLE IF NOT EXISTS purchase_bills (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  supplier_id  INT UNSIGNED NOT NULL,
  bill_no      VARCHAR(60)  NOT NULL,
  bill_date    DATE NULL,
  amount       DECIMAL(12,2) NULL,
  book_count   INT UNSIGNED NULL,
  UNIQUE KEY uq_bills (supplier_id, bill_no),
  CONSTRAINT fk_bills_supplier FOREIGN KEY (supplier_id) REFERENCES suppliers (id)
);

-- =====================================================================================
-- 7. EXPORT TO SOUL  (A8)  -- export_batches is created above, before books
-- =====================================================================================

-- Column mapping for the SOUL file (Excel header and MARC 21 tag per field)
CREATE TABLE IF NOT EXISTS export_columns (
  id            INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  field_key     VARCHAR(40)  NOT NULL,                    -- accession, isbn, title, ...
  field_label   VARCHAR(80)  NOT NULL,
  excel_header  VARCHAR(80)  NOT NULL,
  marc_tag      VARCHAR(40)  NULL,                        -- 245 $a
  position      SMALLINT UNSIGNED NOT NULL,
  enabled       TINYINT(1) NOT NULL DEFAULT 1,
  UNIQUE KEY uq_export_field (field_key)
);

-- =====================================================================================
-- 8. CONTRACTOR PAYMENT  (A9)
-- =====================================================================================

CREATE TABLE IF NOT EXISTS payment_claims (
  id                  INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  project_id          INT UNSIGNED NOT NULL,
  code                VARCHAR(30) NOT NULL,               -- Claim 1
  export_batch_id     INT UNSIGNED NULL,
  record_count        INT UNSIGNED NOT NULL DEFAULT 0,
  rate                DECIMAL(8,2)  NOT NULL,
  gross_amount        DECIMAL(12,2) NOT NULL,
  tds_amount          DECIMAL(12,2) NOT NULL DEFAULT 0,
  net_amount          DECIMAL(12,2) NOT NULL,
  status              ENUM('draft','raised','institute_paid','contractor_paid') NOT NULL DEFAULT 'draft',
  raised_at           DATE NULL,
  institute_paid_at   DATE NULL,
  contractor_due_at   DATE NULL,
  contractor_paid_at  DATE NULL,
  payment_ref         VARCHAR(100) NULL,                  -- UTR / cheque number
  created_at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_claims_code (project_id, code),
  CONSTRAINT fk_claims_project FOREIGN KEY (project_id)      REFERENCES projects (id),
  CONSTRAINT fk_claims_batch   FOREIGN KEY (export_batch_id) REFERENCES export_batches (id)
);

-- Standard rates the admin sets once. A person whose pay type has no rate of their own is paid at these.
CREATE TABLE IF NOT EXISTS pay_rates (
  project_id   INT UNSIGNED NOT NULL,
  pay_type     ENUM('per_book','per_day','per_hour','project') NOT NULL,
  rate         DECIMAL(10,2) NOT NULL DEFAULT 0,              -- 0 = no standard rate
  updated_at   DATETIME NULL ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (project_id, pay_type),
  CONSTRAINT fk_payrates_project FOREIGN KEY (project_id) REFERENCES projects (id)
);

-- Approved payments to operators (approved = paid). Due = earned on their terms - these (not cancelled).
CREATE TABLE IF NOT EXISTS pay_payments (
  id             INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  project_id     INT UNSIGNED NOT NULL DEFAULT 1,
  operator_code  VARCHAR(20)  NOT NULL,
  contractor_id  INT UNSIGNED NULL,                           -- paid through this contractor
  up_to          DATE         NOT NULL,                       -- covers work up to this date
  pay_type       ENUM('per_book','per_day','per_hour','project') NULL,
  rate           DECIMAL(10,2) NULL,                          -- terms at the time of approval
  quantity       DECIMAL(12,2) NULL,                          -- books / days / hours up to that date
  earned         DECIMAL(12,2) NOT NULL DEFAULT 0,            -- earned in total at that time
  amount         DECIMAL(12,2) NOT NULL,                      -- paid now
  reference      VARCHAR(100) NULL,                           -- UTR, cheque number, "cash"
  note           VARCHAR(300) NULL,
  approved_by    VARCHAR(20)  NOT NULL,
  approved_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  cancelled_by   VARCHAR(20)  NULL,
  cancelled_at   DATETIME     NULL,
  cancel_reason  VARCHAR(200) NULL,
  KEY ix_paypay_operator (operator_code, cancelled_at),
  CONSTRAINT fk_paypay_project    FOREIGN KEY (project_id)    REFERENCES projects (id),
  CONSTRAINT fk_paypay_operator   FOREIGN KEY (operator_code) REFERENCES users (code) ON UPDATE CASCADE,
  CONSTRAINT fk_paypay_contractor FOREIGN KEY (contractor_id) REFERENCES contractors (id)
);

-- Deductions and notes: damaged RFID tags, records corrected free of charge, penalties
CREATE TABLE IF NOT EXISTS payment_adjustments (
  id          INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  project_id  INT UNSIGNED NOT NULL,
  claim_id    INT UNSIGNED NULL,
  label       VARCHAR(150) NOT NULL,
  quantity    INT NULL,
  unit        VARCHAR(30) NULL,                           -- tags, records
  amount      DECIMAL(12,2) NOT NULL DEFAULT 0,           -- negative = deduction
  created_by  VARCHAR(20) NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_adjust_project FOREIGN KEY (project_id) REFERENCES projects (id),
  CONSTRAINT fk_adjust_claim   FOREIGN KEY (claim_id)   REFERENCES payment_claims (id)
);

-- =====================================================================================
-- 9. SETTINGS  (A10)
-- =====================================================================================

-- Targets and other single values (Settings > Targets and shift)
CREATE TABLE IF NOT EXISTS settings (
  project_id   INT UNSIGNED NOT NULL,
  setting_key  VARCHAR(40)  NOT NULL,                     -- daily, rft, idle ...
  label        VARCHAR(100) NOT NULL,
  sub          VARCHAR(150) NULL,
  value        VARCHAR(100) NOT NULL,
  value_type   ENUM('number','percent','text','time','minutes') NOT NULL DEFAULT 'text',
  sort_order   TINYINT UNSIGNED NOT NULL DEFAULT 0,
  updated_by   VARCHAR(20) NULL,
  updated_at   DATETIME NULL ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (project_id, setting_key),
  CONSTRAINT fk_settings_project FOREIGN KEY (project_id) REFERENCES projects (id)
);

-- How the operator score is made (must add up to 100)
CREATE TABLE IF NOT EXISTS score_weights (
  project_id  INT UNSIGNED NOT NULL,
  part_key    VARCHAR(20)  NOT NULL,                      -- accuracy, output, time
  label       VARCHAR(80)  NOT NULL,
  weight      TINYINT UNSIGNED NOT NULL,
  PRIMARY KEY (project_id, part_key),
  CONSTRAINT fk_weights_project FOREIGN KEY (project_id) REFERENCES projects (id)
);

-- Email reports (Settings > Email reports): the mail server and sender, one row per project
CREATE TABLE IF NOT EXISTS email_settings (
  project_id     INT UNSIGNED NOT NULL PRIMARY KEY,
  enabled        TINYINT(1)   NOT NULL DEFAULT 0,             -- 0 = no scheduled email is sent
  smtp_host      VARCHAR(150) NULL,
  smtp_port      SMALLINT UNSIGNED NOT NULL DEFAULT 587,
  smtp_security  ENUM('starttls','ssl','none') NOT NULL DEFAULT 'starttls',
  smtp_user      VARCHAR(150) NULL,
  smtp_password  VARCHAR(500) NULL,                           -- encrypted (AES-256-GCM), never sent to the browser
  from_name      VARCHAR(100) NULL,
  from_email     VARCHAR(150) NULL,                           -- the Gmail address reports are sent from (also the login)
  receivers      VARCHAR(2000) NULL,                          -- email addresses the reports go to, comma separated
  reply_to       VARCHAR(150) NULL,                           -- no longer used
  signature      VARCHAR(1000) NULL,                          -- added at the end of every email
  updated_by     VARCHAR(20)  NULL,
  updated_at     DATETIME NULL ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_emailset_project FOREIGN KEY (project_id) REFERENCES projects (id)
);

-- Which reports go to whom, and when (every day / week / month at a time)
CREATE TABLE IF NOT EXISTS email_schedules (
  id             INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  project_id     INT UNSIGNED NOT NULL DEFAULT 1,
  name           VARCHAR(100) NOT NULL,
  enabled        TINYINT(1)   NOT NULL DEFAULT 1,
  frequency      ENUM('daily','weekly','monthly') NOT NULL DEFAULT 'daily',
  send_time      TIME         NOT NULL DEFAULT '18:00:00',    -- local time
  week_days      VARCHAR(30)  NULL,                           -- daily: days to send (Mon,Tue...), empty = every day; weekly: the one day
  month_day      TINYINT      NOT NULL DEFAULT 1,             -- monthly: 1-31 (a short month uses its last day), 0 = last day
  period         VARCHAR(20)  NOT NULL DEFAULT 'today',       -- today, yesterday, this_week, last_week, last_7, this_month, last_month, last_30
  reports        VARCHAR(200) NOT NULL,                       -- report keys: work,daily,attendance ...
  formats        VARCHAR(30)  NOT NULL DEFAULT 'pdf',         -- pdf,xlsx,csv attached
  in_body        TINYINT(1)   NOT NULL DEFAULT 1,             -- also show the tables in the email
  recipients     VARCHAR(2000) NOT NULL,                      -- To (empty = all receivers in email_settings)
  cc             VARCHAR(2000) NULL,
  bcc            VARCHAR(2000) NULL,
  subject        VARCHAR(200) NULL,                           -- {project} {period} {date} {name}
  message        VARCHAR(2000) NULL,
  armed_from     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP, -- no send for a time before the schedule was saved
  last_slot      DATETIME     NULL,                           -- the last planned time that was handled (UTC)
  last_sent_at   DATETIME     NULL,
  last_status    ENUM('sent','failed') NULL,
  last_error     VARCHAR(500) NULL,
  created_by     VARCHAR(20)  NULL,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     DATETIME NULL ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_emailsch_project FOREIGN KEY (project_id) REFERENCES projects (id)
);

-- Every email sent (or tried): scheduled, "Send now" and test emails
CREATE TABLE IF NOT EXISTS email_log (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  schedule_id  INT UNSIGNED NULL,
  kind         ENUM('scheduled','manual','test') NOT NULL,
  recipients   VARCHAR(2000) NOT NULL,
  subject      VARCHAR(250)  NOT NULL,
  reports      VARCHAR(200)  NULL,
  period_from  DATE NULL,
  period_to    DATE NULL,
  status       ENUM('sent','failed') NOT NULL,
  error        VARCHAR(500) NULL,
  sent_by      VARCHAR(20)  NULL,                             -- null = the scheduler
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_emaillog_time (created_at),
  KEY ix_emaillog_schedule (schedule_id, created_at)
);

-- =====================================================================================
-- 10. ALERTS AND AUDIT
-- =====================================================================================

-- Live floor alerts and the bell (idle too long, break over allowance, late login)
CREATE TABLE IF NOT EXISTS alerts (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  project_id     INT UNSIGNED NOT NULL DEFAULT 1,
  alert_type     ENUM('idle','long_break','late_login','left_early','low_rft','sent_back','system') NOT NULL,
  operator_code  VARCHAR(20) NULL,
  message        VARCHAR(500) NOT NULL,
  severity       ENUM('info','warning','critical') NOT NULL DEFAULT 'warning',
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  read_by        VARCHAR(20) NULL,
  read_at        DATETIME NULL,
  KEY ix_alerts_unread (read_at, created_at),
  CONSTRAINT fk_alerts_operator FOREIGN KEY (operator_code) REFERENCES users (code) ON UPDATE CASCADE
);

-- Every admin change (settings, checks, operators, form layout): "change logged against Shaan M."
CREATE TABLE IF NOT EXISTS audit_log (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_code   VARCHAR(20)  NULL,
  action      VARCHAR(60)  NOT NULL,                      -- settings.update, check.toggle, operator.add, login.fail
  entity      VARCHAR(40)  NULL,
  entity_id   VARCHAR(60)  NULL,
  old_value   JSON NULL,
  new_value   JSON NULL,
  ip_address  VARCHAR(45)  NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_audit_entity (entity, entity_id),
  KEY ix_audit_time (created_at)
);

-- =====================================================================================
-- 11. REPORT VIEWS  (dashboards read these instead of storing numbers twice)
--     Times are stored in UTC; the views show dates and hours in Indian time (+05:30).
-- =====================================================================================

-- Overview > Team today, Operator scorecard (records per day, right first time %)
CREATE OR REPLACE VIEW v_operator_daily AS
SELECT b.operator_id                                   AS operator_code,
       DATE(CONVERT_TZ(b.created_at, '+00:00', '+05:30'))                              AS work_date,
       COUNT(*)                                        AS records,
       SUM(b.flag_count > 0)                           AS flagged,
       SUM(b.status IN ('accepted','exported','loaded')) AS accepted,
       ROUND(100 * SUM(b.flag_count = 0) / COUNT(*), 1) AS rft_percent
FROM books b
GROUP BY b.operator_id, DATE(CONVERT_TZ(b.created_at, '+00:00', '+05:30'));

-- Hourly output grid
CREATE OR REPLACE VIEW v_hourly_output AS
SELECT b.operator_id AS operator_code, DATE(CONVERT_TZ(b.created_at, '+00:00', '+05:30')) AS work_date, HOUR(CONVERT_TZ(b.created_at, '+00:00', '+05:30')) AS hour_of_day, COUNT(*) AS records
FROM books b
GROUP BY b.operator_id, DATE(CONVERT_TZ(b.created_at, '+00:00', '+05:30')), HOUR(CONVERT_TZ(b.created_at, '+00:00', '+05:30'));

-- Review queue (A5)
CREATE OR REPLACE VIEW v_review_queue AS
SELECT f.id AS flag_id, f.book_id, b.accession, b.title, b.operator_id AS operator_code, u.full_name AS operator_name,
       f.flag_type, f.kind, f.tone, f.title AS flag_title, f.field_key, f.reason, f.entered_value, f.suggested_value,
       f.created_at
FROM book_flags f
JOIN books b ON b.id = f.book_id
JOIN users u ON u.code = b.operator_id
WHERE f.status = 'open';

-- Overview > checks flagged, Data quality
CREATE OR REPLACE VIEW v_flags_by_check AS
SELECT flag_type, COUNT(*) AS total, SUM(status = 'open') AS open_now, SUM(DATE(CONVERT_TZ(created_at, '+00:00', '+05:30')) = DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '+05:30'))) AS today
FROM book_flags
GROUP BY flag_type;

-- Overview > pipeline
CREATE OR REPLACE VIEW v_pipeline AS
SELECT project_id,
       COUNT(*)                        AS entered,
       COUNT(rfid_pasted_at)           AS rfid_pasted,
       COUNT(rfid_programmed_at)       AS rfid_programmed,
       COUNT(rfid_verified_at)         AS rfid_verified,
       COUNT(shelved_at)               AS shelved,
       SUM(status IN ('accepted','exported','loaded')) AS accepted,
       SUM(status = 'loaded')          AS loaded_into_soul
FROM books
GROUP BY project_id;

-- DDC check > books per main class
CREATE OR REPLACE VIEW v_ddc_by_class AS
SELECT CONCAT(LEFT(b.ddc, 1), '00') AS main_class, c.label, COUNT(*) AS books
FROM books b
LEFT JOIN ddc_classes c ON c.code = CONCAT(LEFT(b.ddc, 1), '00')
WHERE b.ddc REGEXP '^[0-9]'
GROUP BY CONCAT(LEFT(b.ddc, 1), '00'), c.label;

-- Contractor payment > by operator
CREATE OR REPLACE VIEW v_payment_by_operator AS
SELECT b.project_id, b.operator_id AS operator_code, u.full_name AS operator_name,
       COUNT(*) AS accepted_records, COUNT(*) * p.rate_per_record AS value
FROM books b
JOIN users u    ON u.code = b.operator_id
JOIN projects p ON p.id = b.project_id
WHERE b.status IN ('accepted','exported','loaded')
GROUP BY b.project_id, b.operator_id, u.full_name, p.rate_per_record;

-- Attendance > month grid (hours entering, late days)
CREATE OR REPLACE VIEW v_attendance_month AS
SELECT a.operator_code, u.full_name, DATE_FORMAT(a.work_date, '%Y-%m') AS month,
       COUNT(*) AS days_present, SUM(a.late_minutes > 0) AS late_days,
       ROUND(SUM(a.entering_seconds) / 3600, 1) AS hours_entering,
       ROUND(AVG(a.entering_seconds) / 3600, 1) AS avg_hours_per_day
FROM attendance_days a
JOIN users u ON u.code = a.operator_code
WHERE a.status = 'present'
GROUP BY a.operator_code, u.full_name, DATE_FORMAT(a.work_date, '%Y-%m');

-- Starting data for a new database is in seed.sql (run once, when the projects table is empty).
