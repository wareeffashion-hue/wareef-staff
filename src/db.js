import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Each entry upgrades the schema by one version (PRAGMA user_version).
const MIGRATIONS = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'employee')),
    password_hash TEXT,                 -- NULL until the manager sets one
    active INTEGER NOT NULL DEFAULT 1,
    salary REAL NOT NULL DEFAULT 0,     -- monthly, SAR
    periods TEXT,                       -- JSON array of schedule period ids; NULL = all
    day_off INTEGER,                    -- weekly day off 0..6 (0 = Sunday), NULL = none
    can_log_ops INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- type: in | out | leave (temporary exit) | back (return from exit)
  -- ts is always the server clock; client_ts is only kept to detect tampered device clocks.
  CREATE TABLE punches (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    ts INTEGER NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('in', 'out', 'leave', 'back')),
    note TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'self' CHECK (source IN ('self', 'manager')),
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    ip TEXT, device TEXT, user_agent TEXT,
    lat REAL, lng REAL, accuracy REAL,
    client_ts INTEGER,
    flags TEXT NOT NULL DEFAULT '[]',
    voided INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX punches_user_date ON punches(user_id, date, ts);
  CREATE INDEX punches_date ON punches(date);
  CREATE INDEX punches_device ON punches(device, ts);

  -- Approved leave, sick days, holidays. user_id NULL = whole company.
  CREATE TABLE excuses (
    id INTEGER PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('leave', 'sick', 'holiday', 'excused')),
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX excuses_date ON excuses(date);

  CREATE TABLE deductions (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    amount REAL NOT NULL CHECK (amount > 0),
    category TEXT NOT NULL CHECK (category IN ('late', 'absence', 'early', 'exit', 'violation', 'damage', 'other')),
    reason TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX deductions_user_date ON deductions(user_id, date);

  -- Debt ledger: kind 'loan' adds to what the employee owes, 'repayment' reduces it.
  CREATE TABLE debts (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('loan', 'repayment')),
    amount REAL NOT NULL CHECK (amount > 0),
    note TEXT NOT NULL DEFAULT '',
    from_salary INTEGER NOT NULL DEFAULT 1, -- repayment taken out of the salary (vs paid in cash)
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX debts_user_date ON debts(user_id, date);

  -- One row per day: order counts per sales channel, shipments, returns.
  CREATE TABLE daily_ops (
    date TEXT PRIMARY KEY,
    channels TEXT NOT NULL DEFAULT '{}',   -- {"salla": {"count": 12, "amount": 3400}, ...}
    shipments INTEGER NOT NULL DEFAULT 0,
    returns INTEGER NOT NULL DEFAULT 0,
    notes TEXT NOT NULL DEFAULT '',
    updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    updated_at INTEGER NOT NULL
  );

  -- kind: merchant_return (returned to/from merchants) | new_goods (received stock)
  CREATE TABLE stock_moves (
    id INTEGER PRIMARY KEY,
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('merchant_return', 'new_goods')),
    party TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    quantity REAL NOT NULL DEFAULT 0,
    value REAL NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX stock_moves_date ON stock_moves(date);

  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('achievement', 'note', 'issue', 'request')),
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'closed')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX tickets_user ON tickets(user_id, created_at);
  CREATE INDEX tickets_date ON tickets(date);
  CREATE TABLE ticket_replies (
    id INTEGER PRIMARY KEY,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX ticket_replies_ticket ON ticket_replies(ticket_id, created_at);

  -- Every change a manager makes to records, so edits can't hide.
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    target_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    details TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX audit_log_ts ON audit_log(ts);
  `,
  // v2: per-employee permissions, daily metrics, release/shortage requests, invoice lines.
  `
  ALTER TABLE users ADD COLUMN perms TEXT NOT NULL DEFAULT '[]';
  UPDATE users SET perms = '["orders","stock"]' WHERE can_log_ops = 1;
  UPDATE users SET perms = '["orders","stock","m:returns_system"]' WHERE username = 'abdulmalik';
  UPDATE users SET perms = '["m:shipments","m:returns_warehouse","m:orders_prepared"]' WHERE username = 'abdullah';
  UPDATE users SET perms = '["requests"]' WHERE username = 'basem';
  UPDATE users SET perms = '["m:daily_edits"]' WHERE username = 'safwan';
  UPDATE users SET perms = '["m:pending_issues","m:pending_chats"]' WHERE username = 'monther';

  -- One number (and optional note) per metric per day, e.g. orders prepared, pending chats.
  CREATE TABLE daily_metrics (
    date TEXT NOT NULL,
    key TEXT NOT NULL,
    value REAL NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (date, key)
  );
  INSERT INTO daily_metrics (date, key, value, updated_by, updated_at)
    SELECT date, 'shipments', shipments, updated_by, updated_at FROM daily_ops WHERE shipments > 0;
  INSERT INTO daily_metrics (date, key, value, updated_by, updated_at)
    SELECT date, 'returns_system', returns, updated_by, updated_at FROM daily_ops WHERE returns > 0;

  ALTER TABLE stock_moves ADD COLUMN invoice_no TEXT NOT NULL DEFAULT '';
  ALTER TABLE stock_moves ADD COLUMN sku TEXT NOT NULL DEFAULT '';

  -- kind: release (فسح لإرجاع منتجات) | shortage (طلب نواقص)
  CREATE TABLE requests (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('release', 'shortage')),
    sku TEXT NOT NULL,
    quantity REAL NOT NULL CHECK (quantity > 0),
    reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'done')),
    response TEXT NOT NULL DEFAULT '',
    handled_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX requests_status ON requests(status, created_at);
  CREATE INDEX requests_user ON requests(user_id, created_at);
  `,
  // v3: WhatsApp notifications.
  `
  ALTER TABLE users ADD COLUMN phone TEXT NOT NULL DEFAULT '';
  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY,
    to_phone TEXT NOT NULL,
    body TEXT NOT NULL,
    kind TEXT NOT NULL,
    dedupe_key TEXT UNIQUE,          -- the same reminder is only ever queued once
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL,
    sent_at INTEGER
  );
  CREATE INDEX notifications_status ON notifications(status, id);
  `,
  // v4: leave requests, month close, employee of the month, OTP resets, merchant return tracking,
  // Basem's late-orders numbers.
  `
  -- kind: leave (إجازة) | sick (مرضية) | permission (استئذان بالساعات، same day)
  CREATE TABLE leave_requests (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('leave', 'sick', 'permission')),
    from_date TEXT NOT NULL,
    to_date TEXT NOT NULL,
    from_time TEXT NOT NULL DEFAULT '',
    to_time TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    response TEXT NOT NULL DEFAULT '',
    handled_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX leave_requests_user ON leave_requests(user_id, from_date);
  CREATE INDEX leave_requests_status ON leave_requests(status, created_at);

  -- A closed month is frozen: its payroll is read from the snapshot and money entries are locked.
  CREATE TABLE payroll_closes (
    month TEXT PRIMARY KEY,
    snapshot TEXT NOT NULL,
    closed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    closed_at INTEGER NOT NULL
  );

  CREATE TABLE awards (
    month TEXT PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    score REAL NOT NULL,
    details TEXT NOT NULL DEFAULT '',
    announced_at INTEGER
  );

  CREATE TABLE otp_codes (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
  );

  -- Merchant returns move ready → sent → settled.
  ALTER TABLE stock_moves ADD COLUMN status TEXT NOT NULL DEFAULT '';
  ALTER TABLE stock_moves ADD COLUMN status_note TEXT NOT NULL DEFAULT '';
  ALTER TABLE stock_moves ADD COLUMN status_at INTEGER;
  UPDATE stock_moves SET status = 'ready' WHERE kind = 'merchant_return';

  UPDATE users SET perms = json_insert(json_insert(json_insert(perms, '$[#]', 'm:late_orders'), '$[#]', 'm:late_available'), '$[#]', 'm:late_unavailable')
    WHERE username = 'basem' AND perms NOT LIKE '%late_orders%';
  UPDATE settings SET value = json_insert(json_insert(json_insert(value,
      '$[#]', json('{"key":"late_orders","name":"الطلبات المتأخرة","note":false}')),
      '$[#]', json('{"key":"late_available","name":"منها متوفرة","note":false}')),
      '$[#]', json('{"key":"late_unavailable","name":"منها غير متوفرة","note":true}'))
    WHERE key = 'metrics' AND value NOT LIKE '%late_orders%';
  `,
  // v5: exit permission requested on the spot for a number of minutes (kind 'permission', minutes > 0).
  // The approved window starts when the employee actually steps out (left_at) and closes at their return (back_at).
  `
  ALTER TABLE leave_requests ADD COLUMN minutes INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE leave_requests ADD COLUMN left_at INTEGER;
  ALTER TABLE leave_requests ADD COLUMN back_at INTEGER;
  `,
  // v6: barcode scans: outgoing shipments and customer returns, one row per scanned code.
  `
  CREATE TABLE scans (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('shipment', 'return')),
    code TEXT NOT NULL,
    date TEXT NOT NULL,
    ts INTEGER NOT NULL,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    UNIQUE (kind, code)
  );
  CREATE INDEX scans_day ON scans(date, kind);
  UPDATE users SET perms = json_insert(perms, '$[#]', 'scan') WHERE username = 'abdullah' AND perms NOT LIKE '%"scan"%';
  `,
  // v7: phone notifications (Web Push): one row per device that allowed notifications.
  `
  CREATE TABLE push_subscriptions (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_agent TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_ok_at INTEGER,
    fails INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);
  -- reminders that must reach the phone once only (same keys as the WhatsApp queue)
  CREATE TABLE push_sent (key TEXT PRIMARY KEY, ts INTEGER NOT NULL);
  `,
  // v8: exchanges shipped ahead of the customer's return: the return tracking number, matched when the warehouse scans it.
  `
  CREATE TABLE exchanges (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL DEFAULT 'exchange' CHECK (kind IN ('exchange', 'refund')),
    tracking TEXT NOT NULL UNIQUE,
    order_no TEXT NOT NULL DEFAULT '',
    customer TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    date TEXT NOT NULL,
    received_at INTEGER,
    received_scan_id INTEGER,
    received_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    due_notified_at INTEGER
  );
  CREATE INDEX exchanges_open ON exchanges(received_at, date);
  UPDATE users SET perms = json_insert(perms, '$[#]', 'exchanges') WHERE username = 'monther' AND perms NOT LIKE '%"exchanges"%';
  `,
  // v9 (additions): change log, broadcasts, decisions, chat, shortages, corrections, delegated deductions, notes.
  // New tables only; nothing existing is altered.
  `
  -- every edit to attendance, salary and returns: who, when, value before and after, and why
  CREATE TABLE change_log (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    area TEXT NOT NULL CHECK (area IN ('attendance', 'salary', 'returns')),
    action TEXT NOT NULL,
    target_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    ref TEXT NOT NULL DEFAULT '',
    before TEXT NOT NULL DEFAULT '',
    after TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX change_log_ts ON change_log(ts);
  CREATE INDEX change_log_target ON change_log(target_user_id, ts);

  -- custom WhatsApp messages from a supervisor
  CREATE TABLE broadcasts (
    id INTEGER PRIMARY KEY,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    body TEXT NOT NULL,
    recipients TEXT NOT NULL DEFAULT '[]',
    queued INTEGER NOT NULL DEFAULT 0
  );

  -- administrative decisions issued as PDF, with read acknowledgements
  CREATE TABLE decisions (
    id INTEGER PRIMARY KEY,
    seq INTEGER NOT NULL,
    hijri_year INTEGER NOT NULL,
    number TEXT NOT NULL,
    title TEXT NOT NULL,
    subtitle TEXT NOT NULL DEFAULT '',
    preamble TEXT NOT NULL DEFAULT '',
    articles TEXT NOT NULL DEFAULT '[]',
    issued_date TEXT NOT NULL,
    effective_date TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'issued')),
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    issued_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    issued_at INTEGER,
    UNIQUE (hijri_year, seq)
  );
  CREATE TABLE decision_recipients (
    decision_id INTEGER NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE,
    file_status TEXT NOT NULL DEFAULT 'pending' CHECK (file_status IN ('pending', 'sent', 'failed', 'no_phone')),
    file_attempts INTEGER NOT NULL DEFAULT 0,
    file_error TEXT,
    file_sent_at INTEGER,
    seen_at INTEGER,
    ack_at INTEGER,
    PRIMARY KEY (decision_id, user_id)
  );

  -- internal chat: one-to-one or group; whoever starts it picks the members
  CREATE TABLE chats (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    is_group INTEGER NOT NULL DEFAULT 0,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL
  );
  CREATE TABLE chat_members (
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_read INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (chat_id, user_id)
  );
  CREATE TABLE chat_messages (
    id INTEGER PRIMARY KEY,
    chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    ts INTEGER NOT NULL
  );
  CREATE INDEX chat_messages_chat ON chat_messages(chat_id, id);
  CREATE INDEX chat_members_user ON chat_members(user_id);

  -- products out of stock, followed until supplied (in full or in parts)
  CREATE TABLE shortages (
    id INTEGER PRIMARY KEY,
    sku TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    qty INTEGER NOT NULL DEFAULT 1,
    qty_done INTEGER NOT NULL DEFAULT 0,
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
    assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    due_date TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'partial', 'done', 'cancelled')),
    note TEXT NOT NULL DEFAULT '',
    image TEXT,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    done_at INTEGER,
    done_by INTEGER REFERENCES users(id) ON DELETE SET NULL
  );
  CREATE INDEX shortages_status ON shortages(status);
  CREATE TABLE shortage_events (
    id INTEGER PRIMARY KEY,
    shortage_id INTEGER NOT NULL REFERENCES shortages(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    kind TEXT NOT NULL,
    qty INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX shortage_events_item ON shortage_events(shortage_id, ts);

  -- an employee asks to correct a punch; a supervisor approves (the punch is then added) or rejects
  CREATE TABLE corrections (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('in', 'out', 'leave', 'back')),
    time TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at INTEGER NOT NULL,
    decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    decided_at INTEGER,
    response TEXT NOT NULL DEFAULT '',
    punch_id INTEGER
  );
  CREATE INDEX corrections_status ON corrections(status, created_at);

  -- deductions recorded by a delegated employee, applied to payroll only once a supervisor approves
  CREATE TABLE deduction_requests (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount REAL NOT NULL,
    category TEXT NOT NULL,
    date TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    decided_at INTEGER,
    response TEXT NOT NULL DEFAULT '',
    deduction_id INTEGER
  );
  CREATE INDEX deduction_requests_status ON deduction_requests(status, created_at);

  -- notes raised on an employee (seen by supervisors)
  CREATE TABLE employee_notes (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX employee_notes_user ON employee_notes(user_id, created_at);

  -- Basem raises shortages, so he manages the new shortages list
  UPDATE users SET perms = json_insert(perms, '$[#]', 'shortages') WHERE username = 'basem' AND perms NOT LIKE '%"shortages"%';
  `,
  // v10 — additions phase 2: cases a supervisor reviews (missing checkout, exit without permission)
  // and one-off changes to the working hours.
  `
  CREATE TABLE review_cases (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('missing_out', 'unauthorized_exit')),
    ref TEXT NOT NULL,                 -- period id, or the exit punch time
    period_name TEXT NOT NULL DEFAULT '',
    started_at INTEGER,                -- exit start / period end
    ended_at INTEGER,
    minutes INTEGER NOT NULL DEFAULT 0,
    amount REAL NOT NULL DEFAULT 0,    -- proposed deduction
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'dismissed')),
    created_at INTEGER NOT NULL,
    decided_by INTEGER REFERENCES users(id),
    decided_at INTEGER,
    response TEXT NOT NULL DEFAULT '',
    deduction_id INTEGER,
    UNIQUE (user_id, date, kind, ref)
  );
  CREATE INDEX review_cases_status ON review_cases(status, date);
  CREATE INDEX review_cases_user ON review_cases(user_id, date);

  CREATE TABLE shift_exceptions (
    id INTEGER PRIMARY KEY,
    date TEXT NOT NULL,
    user_id INTEGER REFERENCES users(id),  -- NULL = everyone
    periods TEXT NOT NULL DEFAULT '[]',    -- [] = no work that day
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id),
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX shift_exceptions_day ON shift_exceptions(date, COALESCE(user_id, 0));
  `,
  // v11 — additions phase 3: a selfie taken with a suspicious punch (kept 30 days, supervisors only)
  `
  CREATE TABLE punch_selfies (
    punch_id INTEGER PRIMARY KEY REFERENCES punches(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    file TEXT NOT NULL,
    flags TEXT NOT NULL DEFAULT '[]',
    sent INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX punch_selfies_time ON punch_selfies(created_at);
  `,
  // v12 — payroll period: a closed month remembers the dates it covered (null = calendar month)
  `
  ALTER TABLE payroll_closes ADD COLUMN period_from TEXT;
  ALTER TABLE payroll_closes ADD COLUMN period_to TEXT;
  `,
  // v13 — the owner asked for the payroll month from the 27th to the 27th (2026-11-28): a start day
  // saved earlier (the old default was the 1st) moves to the 27th; it can still be changed in settings.
  `
  UPDATE settings SET value = '27' WHERE key = 'payroll_start_day';
  `,
  // v14 — the owner changed it the same day: the payroll month runs from the 28th to the 27th.
  `
  UPDATE settings SET value = '28' WHERE key = 'payroll_start_day';
  `,
  // v15 — HR file (2026-11-28): the employee's record, salary parts, documents with expiry dates,
  // unpaid leave, overtime pay, custody items, the discipline ladder and calendar events.
  // Written so it can run again over its own columns (a test rewinds user_version past it).
  (db) => {
    const has = (t, c) => db.prepare(`SELECT 1 FROM pragma_table_info('${t}') WHERE name = ?`).get(c);
    for (const [t, c, def] of [
      ['users', 'hire_date', "TEXT"],
      ['users', 'birth_date', "TEXT"],
      ['users', 'national_id', "TEXT NOT NULL DEFAULT ''"],
      ['users', 'nationality', "TEXT NOT NULL DEFAULT ''"],
      ['users', 'saudi', "INTEGER NOT NULL DEFAULT 0"],
      ['users', 'job_title', "TEXT NOT NULL DEFAULT ''"],
      ['users', 'contract_type', "TEXT NOT NULL DEFAULT ''"],
      ['users', 'contract_end', "TEXT"],
      ['users', 'iban', "TEXT NOT NULL DEFAULT ''"],
      ['users', 'emergency', "TEXT NOT NULL DEFAULT ''"],
      ['users', 'basic', "REAL"],
      ['users', 'housing', "REAL NOT NULL DEFAULT 0"],
      ['users', 'transport', "REAL NOT NULL DEFAULT 0"],
      ['users', 'gosi', "INTEGER NOT NULL DEFAULT 0"],
      ['excuses', 'unpaid', "INTEGER NOT NULL DEFAULT 0"]
    ]) if (!has(t, c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`);
    db.exec(`  CREATE TABLE IF NOT EXISTS documents (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    number TEXT NOT NULL DEFAULT '',
    expires_on TEXT,
    file TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS documents_user ON documents(user_id);
  CREATE INDEX IF NOT EXISTS documents_expiry ON documents(expires_on);
  CREATE TABLE IF NOT EXISTS overtime (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    minutes INTEGER NOT NULL CHECK (minutes > 0),
    amount REAL NOT NULL CHECK (amount >= 0),
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS overtime_user_date ON overtime(user_id, date);
  CREATE TABLE IF NOT EXISTS custody (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item TEXT NOT NULL,
    serial TEXT NOT NULL DEFAULT '',
    value REAL NOT NULL DEFAULT 0,
    given_on TEXT NOT NULL,
    returned_on TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS custody_user ON custody(user_id);
  CREATE TABLE IF NOT EXISTS discipline (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    violation TEXT NOT NULL,
    step INTEGER NOT NULL,
    action TEXT NOT NULL,
    amount REAL NOT NULL DEFAULT 0,
    deduction_id INTEGER REFERENCES deductions(id) ON DELETE SET NULL,
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS discipline_user ON discipline(user_id, date);
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    date TEXT NOT NULL,
    title TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS events_date ON events(date);
    `);
  },
  // v16 — work ID card (2026-12): a secret code for the QR check, the model the employee picked,
  // the issue date and the employee's photo file. Safe to run again, like v15.
  (db) => {
    const has = (c) => db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = ?").get(c);
    for (const [c, def] of [['card_code', 'TEXT'], ['card_style', "TEXT NOT NULL DEFAULT '1'"], ['card_issued_on', 'TEXT'], ['photo', 'TEXT']]) {
      if (!has(c)) db.exec(`ALTER TABLE users ADD COLUMN ${c} ${def}`);
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_card_code ON users(card_code) WHERE card_code IS NOT NULL');
  },
  // v17 — payment vouchers (2026-12-20): the accountant's numbered payment vouchers, which are also the
  // store's expenses (by category). Never deleted: a voucher is approved, rejected or voided with a reason.
  // The change log gets a fourth area, «treasury», so it is rebuilt with the wider CHECK (SQLite can't alter one).
  (db) => {
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'change_log'").get()?.sql || '';
    if (!sql.includes("'treasury'")) {
      db.exec(`CREATE TABLE change_log_new (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    area TEXT NOT NULL CHECK (area IN ('attendance', 'salary', 'returns', 'treasury')),
    action TEXT NOT NULL,
    target_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    ref TEXT NOT NULL DEFAULT '',
    before TEXT NOT NULL DEFAULT '',
    after TEXT NOT NULL DEFAULT '',
    reason TEXT NOT NULL DEFAULT ''
  );
  INSERT INTO change_log_new (id, ts, actor_id, area, action, target_user_id, ref, before, after, reason)
    SELECT id, ts, actor_id, area, action, target_user_id, ref, before, after, reason FROM change_log;
  DROP TABLE change_log;
  ALTER TABLE change_log_new RENAME TO change_log;
  CREATE INDEX change_log_ts ON change_log(ts);
  CREATE INDEX change_log_target ON change_log(target_user_id, ts);`);
    }
    db.exec(`
  CREATE TABLE IF NOT EXISTS vouchers (
    id INTEGER PRIMARY KEY,
    year INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    number TEXT NOT NULL UNIQUE,
    date TEXT NOT NULL,
    payee TEXT NOT NULL,
    payee_vat TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL,
    method TEXT NOT NULL CHECK (method IN ('cash', 'transfer', 'cheque', 'card')),
    method_ref TEXT NOT NULL DEFAULT '',
    amount REAL NOT NULL CHECK (amount > 0),
    vat REAL NOT NULL DEFAULT 0 CHECK (vat >= 0),
    description TEXT NOT NULL DEFAULT '',
    attachment TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'void')),
    response TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    decided_at INTEGER,
    void_reason TEXT NOT NULL DEFAULT '',
    voided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    voided_at INTEGER,
    UNIQUE (year, seq)
  );
  CREATE INDEX IF NOT EXISTS vouchers_date ON vouchers(date);
  CREATE INDEX IF NOT EXISTS vouchers_status ON vouchers(status);
    `);
  },
  // v18 — cash custody (2026-12-20): money handed to an employee by a payment voucher (category «custody»),
  // settled by expense lines or cash returned. A line is never deleted, only voided with a reason.
  `
  CREATE TABLE IF NOT EXISTS cash_custody (
    id INTEGER PRIMARY KEY,
    year INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    number TEXT NOT NULL UNIQUE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    voucher_id INTEGER NOT NULL UNIQUE REFERENCES vouchers(id),
    date TEXT NOT NULL,
    due_date TEXT NOT NULL,
    amount REAL NOT NULL CHECK (amount > 0),
    purpose TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (year, seq)
  );
  CREATE INDEX IF NOT EXISTS cash_custody_user ON cash_custody(user_id);
  CREATE TABLE IF NOT EXISTS custody_lines (
    id INTEGER PRIMARY KEY,
    custody_id INTEGER NOT NULL REFERENCES cash_custody(id),
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('expense', 'return')),
    category TEXT,
    amount REAL NOT NULL CHECK (amount > 0),
    vat REAL NOT NULL DEFAULT 0 CHECK (vat >= 0),
    vendor TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    attachment TEXT,
    voided INTEGER NOT NULL DEFAULT 0,
    void_reason TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS custody_lines_custody ON custody_lines(custody_id);
  CREATE INDEX IF NOT EXISTS custody_lines_date ON custody_lines(date);
  `,
  // v19 — custody lines need the owner's approval (2026-12-20): an expense or cash handed back lowers what the
  // holder owes only once approved. Lines from before stay approved. Cash counts of the custody's box are kept
  // in full, so a shortage or surplus can be traced to the count that showed it.
  (db) => {
    const has = (c) => db.prepare("SELECT 1 FROM pragma_table_info('custody_lines') WHERE name = ?").get(c);
    if (!has('status')) db.exec("ALTER TABLE custody_lines ADD COLUMN status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('pending', 'approved', 'rejected'))");
    if (!has('decided_by')) db.exec('ALTER TABLE custody_lines ADD COLUMN decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL');
    if (!has('decided_at')) db.exec('ALTER TABLE custody_lines ADD COLUMN decided_at INTEGER');
    if (!has('response')) db.exec("ALTER TABLE custody_lines ADD COLUMN response TEXT NOT NULL DEFAULT ''");
    db.exec(`
  CREATE TABLE IF NOT EXISTS custody_counts (
    id INTEGER PRIMARY KEY,
    custody_id INTEGER NOT NULL REFERENCES cash_custody(id),
    date TEXT NOT NULL,
    counted REAL NOT NULL CHECK (counted >= 0),
    expected REAL NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS custody_counts_custody ON custody_counts(custody_id, id);
    `);
  },
  // v20 — merchant accounts (2026-12-20): merchants with an opening balance, their purchase invoices and
  // credit notes, and payment vouchers tied to a merchant. Entries are voided with a reason, never deleted.
  (db) => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('vouchers') WHERE name = 'merchant_id'").get()) db.exec('ALTER TABLE vouchers ADD COLUMN merchant_id INTEGER');
    db.exec(`
  CREATE TABLE IF NOT EXISTS merchants (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    vat_number TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    terms_days INTEGER NOT NULL DEFAULT 30,
    opening_balance REAL NOT NULL DEFAULT 0,
    opening_date TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS merchant_entries (
    id INTEGER PRIMARY KEY,
    merchant_id INTEGER NOT NULL REFERENCES merchants(id),
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('invoice', 'credit')),
    ref_no TEXT NOT NULL DEFAULT '',
    amount REAL NOT NULL CHECK (amount > 0),
    vat REAL NOT NULL DEFAULT 0 CHECK (vat >= 0),
    due_date TEXT,
    description TEXT NOT NULL DEFAULT '',
    attachment TEXT,
    voided INTEGER NOT NULL DEFAULT 0,
    void_reason TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS merchant_entries_merchant ON merchant_entries(merchant_id, date);
  CREATE INDEX IF NOT EXISTS vouchers_merchant ON vouchers(merchant_id);
    `);
  },
  // v21 — the accountant's cash book and notes (2026-12-20). Money that comes into the cash box or the bank,
  // and moves between them, is entered here (money going out is a payment voucher). Entries go through the
  // owner's approval like vouchers and are voided with a reason, never deleted. Notes are kept the same way.
  `
  CREATE TABLE IF NOT EXISTS cash_entries (
    id INTEGER PRIMARY KEY,
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('in', 'transfer')),
    account TEXT NOT NULL CHECK (account IN ('cash', 'bank')),
    to_account TEXT CHECK (to_account IN ('cash', 'bank')),
    amount REAL NOT NULL CHECK (amount > 0),
    source TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'void')),
    response TEXT NOT NULL DEFAULT '',
    void_reason TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    decided_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS cash_entries_date ON cash_entries(date);
  CREATE TABLE IF NOT EXISTS treasury_notes (
    id INTEGER PRIMARY KEY,
    date TEXT NOT NULL,
    ref_type TEXT NOT NULL DEFAULT 'general' CHECK (ref_type IN ('general', 'voucher', 'custody', 'merchant')),
    ref_id INTEGER,
    body TEXT NOT NULL,
    voided INTEGER NOT NULL DEFAULT 0,
    void_reason TEXT NOT NULL DEFAULT '',
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS treasury_notes_ref ON treasury_notes(ref_type, ref_id);
  CREATE INDEX IF NOT EXISTS treasury_notes_date ON treasury_notes(date);
  `,
  // v22 — job roles (2026-12-20): the role an employee was given on the staff screen (accountant,
  // supervisor, ...). It is a label and a starting set of permissions; the permissions decide access.
  (db) => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'job_role'").get()) db.exec("ALTER TABLE users ADD COLUMN job_role TEXT NOT NULL DEFAULT ''");
  },
  // v23 — employees exempt from punching (2026-12-20): no schedule is expected of them, so no absence,
  // lateness, attendance deduction, punch reminder or missing-check-out case. They can still punch.
  (db) => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'attendance_exempt'").get()) db.exec('ALTER TABLE users ADD COLUMN attendance_exempt INTEGER NOT NULL DEFAULT 0');
  },
];

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      if (typeof MIGRATIONS[v] === 'function') MIGRATIONS[v](db); else db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return db;
}

export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function audit(db, actorId, action, targetUserId = null, details = '') {
  db.prepare('INSERT INTO audit_log (ts, actor_id, action, target_user_id, details) VALUES (?, ?, ?, ?, ?)')
    .run(Date.now(), actorId, action, targetUserId, typeof details === 'string' ? details : JSON.stringify(details));
}
