-- =====================================================================================
-- Starting data for a NEW database. The server runs this once, when the projects table is empty.
-- Everything here can be changed afterwards in the app (Settings), so it is never run again.
-- The first admin login is "admin"; its password comes from INITIAL_ADMIN_PASSWORD in server/.env.
-- =====================================================================================

INSERT INTO projects (id, name, start_date, length_days, rate_per_record, tds_percent)
VALUES (1, 'New cataloguing project', UTC_DATE(), 60, 0, 1.00);

INSERT INTO users (code, username, role, full_name, initials, title, status)
VALUES ('AD-01', 'admin', 'admin', 'Administrator', 'AD', 'Admin', 'active');

INSERT INTO shifts (id, project_id, name, start_time, end_time, late_after, lunch_start, lunch_end, break_minutes, idle_minutes)
VALUES (1, 1, 'Day shift', '09:00', '17:30', '09:30', '13:00', '13:30', 15, 10);

INSERT IGNORE INTO accession_counter (id, next_value, pad_length) VALUES (1, 1, 6);

INSERT IGNORE INTO quality_checks (check_key, label, description, kind, enabled, params, sort_order) VALUES
  ('isbn',   'ISBN check digit',      'Flags an ISBN whose last digit does not match',                'rule', 1, NULL, 1),
  ('empty',  'Mandatory fields',      'Blocks save while a mandatory field is empty',                  'rule', 1, NULL, 2),
  ('dup',    'Duplicate detection',   'Same ISBN, or same title, author and edition',                 'rule', 1, NULL, 3),
  ('spell',  'Spelling check',        'Fields marked Spell check in the New record form',            'ai',   1, NULL, 4),
  ('ddc',    'DDC suggestion',        'Flags a DDC number that differs from the suggestion, for review', 'ai', 1, NULL, 5),
  ('spot',   'Random spot check',     '3% of clean records, 10% for operators under the goal',        'rule', 1, '{"percent":3,"lowRftPercent":10,"lowRftBelow":95}', 6);

INSERT IGNORE INTO settings (project_id, setting_key, label, sub, value, value_type, sort_order) VALUES
  (1, 'daily',  'Daily target per operator', 'records',                       '100',   'number',  1),
  (1, 'rft',    'Right first time goal',     '%',                             '95',    'percent', 2),
  (1, 'hourly', 'Target per hour',           'half in the lunch hour',        '15',    'number',  3),
  (1, 'break',  'Break allowance',           'lunch + other breaks, minutes', '30+15', 'minutes', 4),
  (1, 'idle',   'Auto break after no activity for', 'minutes without keyboard or mouse', '10', 'minutes', 5),
  (1, 'full_day_hours', 'Full day (day rate) from', 'working hours', '6', 'number', 6),
  (1, 'half_day_hours', 'Half day (day rate) from', 'working hours', '3', 'number', 7);

INSERT IGNORE INTO score_weights (project_id, part_key, label, weight) VALUES
  (1, 'accuracy', 'Accuracy', 60), (1, 'output', 'Output against target', 25), (1, 'time', 'Time spent entering', 15);

-- Reference lists to start from. Manage them in Settings > Approved name lists.
INSERT IGNORE INTO approved_publishers (name) VALUES
  ('Prentice Hall'), ('MIT Press'), ('McGraw-Hill'), ('Pearson'), ('Wiley'), ('Oxford University Press'), ('Cambridge University Press'),
  ('Khanna Publishers'), ('Laxmi Publications'), ('BPB Publications'), ('Bharati Bhawan'), ('S. Chand'), ('Tata McGraw-Hill'), ('PHI Learning'),
  ('Springer'), ('Elsevier'), ('O''Reilly Media'), ('Addison-Wesley'), ('New Age International'), ('Cengage Learning');

INSERT IGNORE INTO approved_authors (name) VALUES
  ('Kernighan, Brian W.'), ('Ritchie, Dennis M.'), ('Cormen, Thomas H.'), ('Silberschatz, Abraham'), ('Grewal, B. S.'), ('Verma, H. C.'),
  ('Kanetkar, Yashavant'), ('Rajput, R. K.'), ('Punmia, B. C.'), ('Tanenbaum, Andrew S.'), ('Mano, M. Morris'), ('Kreyszig, Erwin');

INSERT IGNORE INTO spelling_corrections (wrong, correct) VALUES
  ('programing','programming'), ('algoritms','algorithms'), ('algorithims','algorithms'), ('enginering','engineering'),
  ('mathamatics','mathematics'), ('mathematcs','mathematics'), ('surveing','surveying'), ('electonics','electronics'),
  ('sytem','system'), ('sytems','systems'), ('computor','computer'), ('databse','database'), ('fundamentels','fundamentals');

INSERT IGNORE INTO ddc_classes (code, label, level) VALUES
  ('000','Computer science, information, general works',1), ('100','Philosophy and psychology',1), ('200','Religion',1),
  ('300','Social sciences',1), ('400','Language',1), ('500','Science',1), ('600','Technology',1),
  ('700','Arts and recreation',1), ('800','Literature',1), ('900','History and geography',1),
  ('004.6','Computer networks',3), ('005.1','Computer programming',3), ('005.133','Specific programming languages',3),
  ('005.43','Operating systems',3), ('005.74','Databases',3), ('510','Mathematics',2), ('530','Physics',2),
  ('620.00151','Engineering mathematics',3), ('621.381','Electronics',3), ('621.31','Electrical machinery',3),
  ('621.4021','Thermal engineering',3), ('526.9','Surveying',3);

INSERT IGNORE INTO export_columns (field_key, field_label, excel_header, marc_tag, position) VALUES
  ('accession', 'Accession number', 'Accession No', 'Holdings field', 1),
  ('isbn',      'ISBN',             'ISBN',         '020 $a',         2),
  ('title',     'Title',            'Title',        '245 $a',         3),
  ('author',    'Author',           'Author',       '100 $a',         4),
  ('publisher', 'Publisher',        'Publisher',    '260 $b',         5),
  ('year',      'Year',             'Year',         '260 $c',         6),
  ('rfid',      'RFID tag ID',      'RFID Tag',     'Local field',    7),
  ('ddc',       'DDC class number', 'Class No',     '082 $a',         8);
