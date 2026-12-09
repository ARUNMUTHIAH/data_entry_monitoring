# 2CQR Library Data Entry Monitor

React (Vite) front end + Node.js (Express) back end, built from the concept screens in
`2CQR_Data_Entry_Monitor_Concept.pdf` and `2CQR_Hourly_Grid_Screen.pdf`. Every screen shows live data from MySQL; there is no built-in sample data.

## Run

```bash
npm install          # root (installs concurrently)
npm run install:all  # server + client dependencies
npm run dev          # API on :4000, React on http://localhost:5173
```

Production: `npm run build` then `npm start`. The server then serves the built React app at http://localhost:4000.

## Screens

| Route | Screen |
|---|---|
| `/operator/login` | F1 Login and start of shift |
| `/operator/my-day` | F2 My day |
| `/operator/new-record` | F3 New book record: ISBN lookup, spell check, quantity (copies), checks as you type |
| `/operator/records/:acc/edit` | Edit a saved record (optionally every copy saved with it) |
| `/operator/my-records` | My records and drafts, with Edit / Continue |
| `/operator/sent-back` | F4 Sent back to me (no tab: opened from the red notice shown when a reviewer sends a record back) |
| End shift button | F5 End of shift |
| `/admin/overview` | A1 Overview |
| `/admin/live-floor` | A2 Live floor |
| `/admin/hourly-output` | Hourly output grid |
| `/admin/operators` | Operators (create, edit, address proof, pay basis) and Contractors |
| `/admin/attendance` | A4 Attendance |
| `/admin/review-queue` | A5 Review queue |
| `/admin/export` | Export data: records saved between two dates, as Excel (CSV) or MARC 21 text |
| `/admin/payment` | Contractor payment: what each person earned in a period, by contractor |
| `/admin/reports` | Reports: work by operator, day by day, attendance, quality, payment, by contractor (CSV and print) |
| `/admin/settings` | A10 Settings |
| `/admin/settings?tab=form` | New record form: add, hide, reorder and validate the fields operators see |
| `/admin/settings?tab=email` | Email reports: mail server and sender, schedules (which reports, to whom, every day / week / month at a time), sent log |

## New book record

- **ISBN lookup.** A valid ISBN (typed, scanned, or Enter / "Look up") fills title, subtitle, edition, authors (surname first),
  publisher, place, year, pages, subjects, DDC and language. Order: a record already in this catalogue, then Open Library,
  then Google Books (set `GOOGLE_BOOKS_API_KEY` for a reliable quota). It never overwrites what the operator typed.
- **Book image.** The ISBN lookup also finds the cover (Open Library, Google Books, or the image of an earlier copy) and shows it
  in the Book image panel. The operator can change it, remove it, or (when no cover is found or the book has no ISBN) upload or
  take a photo of the front cover; photos are shrunk to 1200 px in the browser. On save the image is kept in MySQL
  (`book_images`, `books.cover_image_id`), and every copy saved together shares it. Saving without an image asks first.
  Reviewers see it in the review queue.
- **Spell check.** Hunspell en-US dictionary (`nspell` + `dictionary-en`), a list of common misspellings, library and
  technical terms, and the admin's "words the spell check accepts". It checks every field marked "Spell check", with
  per-word suggestions, Fix all and Ignore.
- **Quantity.** Quantity 4 from accession 073453 saves 073453, 073454, 073455, 073456 as four records in one batch.
  The numbers are reserved in one step on the server.
- **Accession numbers.** Settings → General → Accession number (also Settings → New record form → Accession number): automatic or typed by the operator, prefix,
  suffix and digits (e.g. `LIB/073453/2026`), and the next number. One counter in the database serves every computer and is
  locked while numbers are handed out; a typed number is checked for duplicates and moves the counter past it. When the
  admin makes accession optional, operators can tick "None yet" and add the number later with Edit.
- **RFID tag reader.** Any USB reader that works like a keyboard (types the tag number, then Enter or Tab) works with no driver.
  On New book record the operator taps each copy's tag; the cursor can be in any field except ISBN (where the barcode scanner types).
  Each tap fills the next copy's row, is checked against saved books, and is saved as `books.rfid` (no spaces, capitals) with
  `rfid_pasted_at` / `rfid_verified_at`. A tag can be on one book only. When the RFID field is mandatory, a record cannot be saved
  until every copy has its tag. Edit can replace or add the tag of one copy. Drafts do not keep tags. An ISBN-13 barcode scanned
  outside the ISBN field goes into the ISBN field.
- **Edit.** My records → Edit. For a batch, changes can go to every copy at once. Drafts take no accession number.
- **Form settings** are saved in MySQL (`form_config`); mandatory fields and validation are enforced by the server too.

## Attendance and breaks

- **Working** = logged in and not on a break. Only this counts as working hours.
- **Break** = from *Take a break* until *End break* (lunch too). There is no fixed lunch time and no automatic break:
  a break is only what the operator takes. The screen is locked during a break.
- **No logout**: a day left open is closed at the operator's last activity (shown as "no logout" on Attendance).
- A4 Attendance shows how time is counted, each person's status now, login/logout, working and break, and the
  timeline; click a person for each block of time. The day-by-day grid shows working hours with totals.

## Pay by person

- **Standard rates** (Contractor payment → Standard rates): set once: ₹ per book, per day, per hour, and the project amount.
- Each operator has a work basis (referred by a contractor / by office staff, own contract, company staff) and a payment basis.
  Rate used: the operator's own rate, else their contractor's rate (referred by a contractor with pay terms), else the standard rate for their payment basis.
- **Pay & approve**: for work up to a date, each person's **earned** amount, what is already **paid**, and what is **due**
  (earned − paid), grouped by contractor. **Approve** records the due amount (or a part payment) as paid, with an optional
  UTR / cheque reference, so the same work is never paid twice. Payments made are listed and can be cancelled (the amount
  becomes due again). The pay sheet downloads as CSV. Tables: `pay_rates`, `pay_payments`.

## Reports

Admin → Reports. Six simple tables, each answering one question, for a period (Today, This week, This month, Last month, or
any dates), with a total row, a short "how to read this" note, Download (CSV for Excel) and Print.

| Report | Answers |
|---|---|
| Work done by operator | employment type, days present, active work hours, books entered / approved by reviewer / with errors, error-free %, speed (books / hour) |
| Day by day | operators present, hours, books, the day's target and whether it was met |
| Attendance | working days, present, absent, late, average login, left early, no logout, working / break hours |
| Quality and review | flags by kind per operator, sent back, not fixed yet, most common mistake |
| Payment | earned up to the date, paid in the period, paid in total, due now |
| By contractor | the same work and money added up per contractor (and per office referral / own contract / staff) |

Built in `server/reports.js`; the screen and the CSV use the same data.

## Email reports

Settings → Email reports (also the "Email…" button on Reports).

- **Gmail sender and receivers**: reports are sent through Gmail (smtp.gmail.com, port 587, STARTTLS, fixed). The admin
  enters one sender Gmail and its App password, a sender name and a signature, and a list of receiver emails (add / remove).
  A schedule sends to all receivers, or to the ones it chooses plus other addresses. "Send test" checks the settings before
  saving (empty address = all receivers). The password is stored encrypted (AES-256-GCM, key from
  `EMAIL_SECRET` in `.env`, else from the database login) and is never sent to the browser. A master switch turns all
  scheduled emails on or off.
- **Schedules**: any number. Each one has a name; **every day** (optionally only on chosen weekdays), **every week** (one day)
  or **every month** (day 1–31 or the last day) at a time in library time; the **reports** to include; the **period**
  (today, yesterday, this week, last week, last 7 days, this month, last month, last 30 days, counted from the send day);
  attachments as **PDF, Excel and/or CSV**, and the tables in the email itself; **To, Cc, Bcc**; subject and message with
  `{project}`, `{period}`, `{date}`, `{name}`. Each schedule can be turned off, edited, deleted or sent now.
- A check runs every minute (`server/emailReports.js`). Each planned time is sent once. A time missed while the server was off
  is sent when it starts again; saving a schedule never sends for a time already past.
- **Sent emails**: every scheduled, "Send now" and test email, with the result or the mail server's error.
  Tables: `email_settings`, `email_schedules`, `email_log`.

## Database (MySQL)

Book records, drafts, the accession counter, the edit history and the form settings are stored in MySQL.
Copy `server/.env.example` to `server/.env` and fill in the connection. The tables are in `server/schema.sql`;
the server creates the database and tables itself on start if they are missing. A brand-new database
gets the starting data in `server/seed.sql` once, and the first `admin` login uses `INITIAL_ADMIN_PASSWORD` from `.env`.
Everything after that (project, shift, targets, operators, name lists) is changed in Settings.

| Module | Tables |
|---|---|
| Project, users, login | `projects`, `users`, `contractors`, `operators`, `computers`, `user_sessions`, `login_otps` |
| Shift and attendance (F1, F2, F5, A2, A4) | `shifts`, `attendance_days`, `activity_segments`, `operator_events` |
| Book records (F3, My records) | `books`, `book_drafts`, `accession_counter`, `book_edit_log`, `form_config` |
| Checks and review (A5, F4, A7) | `quality_checks`, `book_flags`, `reviews`, `send_backs` |
| DDC check (A6) | `ddc_classes`, `ddc_decisions` |
| Name lists and spelling | `approved_publishers`, `approved_authors`, `spelling_corrections`, `spelling_accepted_words`, `isbn_lookup_cache`, `suppliers`, `purchase_bills` |
| Export data | reads `books` (date range); `export_batches`, `export_columns` are no longer used |
| Contractor payment | `contractors`, `operators` (pay basis); `payment_claims`, `payment_adjustments` are no longer used |
| Settings (A10) | `settings`, `score_weights` (checks are in `quality_checks`) |
| Email reports | `email_settings`, `email_schedules`, `email_log` |
| Alerts and audit | `alerts`, `audit_log` |
| Reports (views) | `v_operator_daily`, `v_hourly_output`, `v_review_queue`, `v_flags_by_check`, `v_pipeline`, `v_ddc_by_class`, `v_payment_by_operator`, `v_attendance_month` |

Times are stored in UTC; the report views show Indian time.

## Structure

```
server/
  index.js    Express REST API (/api/...)
  auth.js     logins and sessions (scrypt passwords, hashed tokens)
  shift.js    project, shift, targets, attendance (login, breaks, end of shift)
  pay.js      contractors, work basis and pay terms, pay by person for a period
  workflow.js flags, review status, spot checks, DDC questions after each save
  operatorApi.js / adminApi.js  the screens' data, calculated from the database
  refdata.js  approved publishers/authors, misspellings, checks (cached from MySQL)
  schema.sql  tables and report views; seed.sql  starting data for a new database (run once)
  checks.js   admin validation (mandatory, format), ISBN check digit, duplicates, spelling, publisher list, DDC suggestion
  formConfig.js  default fields of the New record form, and the admin's saved layout
  isbnLookup.js  ISBN -> book details (catalogue, Open Library, Google Books)
  spell.js    dictionary spell check
client/
  src/components/   AdminLayout, OperatorLayout, shared UI, icons
  src/pages/operator/  F1-F5
  src/pages/admin/     A1-A10 + Hourly output
```

## Next steps for a real build

- Real authentication with OTP, and a check for registered computers and the institute network.
- Use a real AI model for spelling and DDC checks (they are simulated in `checks.js`).
- Export a real `.xlsx` file (Export data currently downloads CSV, which Excel opens).

## Encrypted API

Every API request and answer is encrypted by the app itself, on top of HTTPS (`server/secureChannel.js`, `client/src/secure.js`).

- **Handshake**: the browser and server agree on keys with X25519; HKDF-SHA256 makes one AES-256-GCM key per direction.
- **Every call** goes to `POST /api/secure`. The method, address, query string, login token and body are all inside the
  ciphertext; the answer (JSON or an image) comes back encrypted and bound to that request. Sequence numbers stop a
  captured request from being replayed. Plain calls to `/api/...` are refused (`ENCRYPTION_REQUIRED`).
- **Downloads** (CSV, Excel, PDF, ZIP, backups, address proofs) use a one-time link `/api/dl/<ticket>`, valid 60 seconds
  from the same address. The login token is never put in a link.
- **Input checks**: query strings give plain text only; `__proto__` / `constructor` / `prototype` keys are removed from
  bodies; very deep or large bodies are refused; handshakes are rate limited per address.
- **HTTPS is still required in production.** The encryption hides data from anyone watching the network, but the app's
  JavaScript itself comes from the server, so someone able to change traffic could change the app. Set `HTTPS_ONLY=true`.
- Keys live in server memory: after a restart the app opens a new channel by itself. With several server processes
  behind a load balancer, use sticky sessions.
- Testing the API by hand (curl, Postman) is no longer possible with plain JSON; use the app.

## RFID reader (HID OMNIKEY 5022 and other PC/SC readers)

Readers such as the OMNIKEY 5022 do not type like a keyboard, and a browser cannot talk to them directly.
`reader-agent/` is a small service that runs on **each operator PC**: it watches the reader through Windows'
own smart card service (`winscard.dll`, no vendor SDK or drivers to install) and passes each tag's ID (UID) to the
2CQR page on that PC.

- **Set up once per PC (live use):** download `reader-setup.zip` from the web app (the "Reader offline · Set up" pill,
  or Overview → "Download reader setup"), unzip, double-click `Install-Reader.cmd`. It installs Node.js if missing
  (winget), copies the agent to `%LOCALAPPDATA%\2CQR\ReaderAgent`, and starts it hidden at every Windows login,
  restarting it if it stops (log: `agent.log` there). Plugging the reader in at any time then shows **Reader online**
  in the page within seconds. Run it as administrator to also let Chrome/Edge reach the agent without the
  "local network" prompt. `Uninstall-Reader.cmd` removes it. The zip is rebuilt by `npm run pack-reader`
  (part of `npm run build`).
- Development: `npm run reader` (also started by `npm run dev`).
- It listens on `http://127.0.0.1:47800` (`/status`, `/events`); change with `READER_AGENT_PORT`. If you change it,
  set `localStorage['2cqr-reader-agent']` in the browser to the new address.
- New record: tapping a tag fills the next empty RFID row (or the row the cursor is in), checked like a typed tag.
- The operator header shows **Reader online / offline**. The status is sent with the 30-second heartbeat, and
  Admin → Live floor shows it on each operator's card, with a count of readers online and offline.
- Keyboard-style readers keep working as before.
- **My records → Tag** writes the record's accession number to a tag: place the tag on the reader, the server checks the
  tag is not on another book, the agent writes and reads it back, and the tag is linked to the record
  (`rfid_programmed_at`). The same happens right after saving a new record, for the tag read for each copy.
- **Data model: 2APL** (the 2CQR Tagging model). ISO 15693 book tags get a 64-byte 2APL image: header `7B`, the item
  ID (accession, up to 16 characters), country `ITEM_COUNTRY_CODE` (default `IN`) and library `ITEM_LIBRARY_CODE`
  (default `2CQR`), each 4-byte block byte-reversed. It is built and checked by the 2CQR card reader SDK's encoder,
  copied unchanged into `reader-agent/sdk/itemId.mjs`. MIFARE / NTAG cards keep plain text.
