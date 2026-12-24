-- StranglerLedger SQLite ACID Mirror Schema (for local dev & fast CI checks)
-- Canonical production & CI schema lives in migrations/postgres/*.sql.
-- Enforces identical invariants: no mutable balance columns, positive integer minor units,
-- append-only immutability triggers, unique idempotency keys, and outbox leasing.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE')),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'FROZEN', 'CLOSED')),
  allow_overdraft INTEGER NOT NULL DEFAULT 0 CHECK (allow_overdraft IN (0, 1)),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, code)
);

CREATE INDEX IF NOT EXISTS idx_accounts_tenant ON accounts (tenant_id, status);

CREATE TABLE IF NOT EXISTS journal_entries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  tenant_id TEXT NOT NULL,
  reference TEXT NOT NULL,
  description TEXT NOT NULL,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('STANDARD', 'TRANSFER_HOLD', 'TRANSFER_SETTLE', 'TRANSFER_RELEASE', 'REVERSAL', 'ADJUSTMENT', 'FEE', 'OPENING')),
  reverses_entry_id TEXT REFERENCES journal_entries(id),
  idempotency_key TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  posted_by TEXT NOT NULL,
  posted_at TEXT NOT NULL,
  UNIQUE (tenant_id, reference)
);

CREATE TABLE IF NOT EXISTS postings (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  journal_entry_id TEXT NOT NULL REFERENCES journal_entries(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  tenant_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_postings_account ON postings (account_id, currency, seq);
CREATE INDEX IF NOT EXISTS idx_postings_entry ON postings (journal_entry_id);

CREATE TRIGGER IF NOT EXISTS trg_journal_entries_no_update
BEFORE UPDATE ON journal_entries
BEGIN
  SELECT RAISE(ABORT, 'journal_entries is strictly append-only; UPDATE is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS trg_journal_entries_no_delete
BEFORE DELETE ON journal_entries
BEGIN
  SELECT RAISE(ABORT, 'journal_entries is strictly append-only; DELETE is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS trg_postings_no_update
BEFORE UPDATE ON postings
BEGIN
  SELECT RAISE(ABORT, 'postings is strictly append-only; UPDATE is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS trg_postings_no_delete
BEFORE DELETE ON postings
BEGIN
  SELECT RAISE(ABORT, 'postings is strictly append-only; DELETE is forbidden');
END;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED')),
  response_status INTEGER,
  response_body_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, endpoint, idempotency_key)
);

CREATE TABLE IF NOT EXISTS transfers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  source_account_id TEXT NOT NULL REFERENCES accounts(id),
  destination_account_id TEXT NOT NULL REFERENCES accounts(id),
  clearing_account_id TEXT NOT NULL REFERENCES accounts(id),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  status TEXT NOT NULL CHECK (status IN (
    'INITIATED',
    'COMPLIANCE_HELD',
    'PENDING_RAIL',
    'SUBMITTED',
    'TIMEOUT_UNKNOWN',
    'SETTLED',
    'FAILED',
    'REVERSED'
  )),
  rail_mode TEXT NOT NULL CHECK (rail_mode IN ('LEGACY', 'MODERN', 'SHADOW_LEGACY_PRIMARY', 'SHADOW_MODERN_PRIMARY')),
  selected_rail TEXT NOT NULL CHECK (selected_rail IN ('LEGACY_CORE', 'MODERN_PARTNER')),
  rail_reference TEXT,
  hold_entry_id TEXT REFERENCES journal_entries(id),
  settlement_entry_id TEXT REFERENCES journal_entries(id),
  reversal_entry_id TEXT REFERENCES journal_entries(id),
  counterparty_name_enc TEXT,
  counterparty_ref_hash TEXT,
  description TEXT NOT NULL DEFAULT '',
  failure_reason TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_transfers_status ON transfers (status, updated_at);
CREATE INDEX IF NOT EXISTS idx_transfers_rail_ref ON transfers (rail_reference);

CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'LEASED', 'PUBLISHED', 'DEAD_LETTER')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_attempt_at TEXT NOT NULL,
  leased_by TEXT,
  lease_expires_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  published_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_outbox_claimable ON outbox_events (status, next_attempt_at, created_at);

CREATE TABLE IF NOT EXISTS processed_events (
  consumer_name TEXT NOT NULL,
  event_id TEXT NOT NULL,
  processed_at TEXT NOT NULL,
  PRIMARY KEY (consumer_name, event_id)
);

CREATE TABLE IF NOT EXISTS routing_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('LEGACY_ONLY', 'MODERN_ONLY', 'CANARY_PERCENT', 'SHADOW_DUAL_WRITE')),
  canary_percent INTEGER NOT NULL DEFAULT 0 CHECK (canary_percent BETWEEN 0 AND 100),
  shadow_primary TEXT NOT NULL DEFAULT 'LEGACY_CORE' CHECK (shadow_primary IN ('LEGACY_CORE', 'MODERN_PARTNER')),
  legacy_timeout_ms INTEGER NOT NULL DEFAULT 2500,
  modern_timeout_ms INTEGER NOT NULL DEFAULT 1500,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO routing_config (id, mode, canary_percent, shadow_primary, legacy_timeout_ms, modern_timeout_ms, updated_by, updated_at)
VALUES (1, 'SHADOW_DUAL_WRITE', 25, 'LEGACY_CORE', 2500, 1500, 'system', '2026-12-24T00:00:00.000Z');

CREATE TABLE IF NOT EXISTS shadow_comparison_logs (
  id TEXT PRIMARY KEY,
  transfer_id TEXT NOT NULL REFERENCES transfers(id),
  primary_rail TEXT NOT NULL,
  shadow_rail TEXT NOT NULL,
  primary_status TEXT NOT NULL,
  shadow_status TEXT NOT NULL,
  matched INTEGER NOT NULL CHECK (matched IN (0, 1)),
  diff_summary TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reconciliation_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  rail TEXT NOT NULL CHECK (rail IN ('LEGACY_CORE', 'MODERN_PARTNER')),
  statement_ref TEXT NOT NULL,
  sla_minutes INTEGER NOT NULL DEFAULT 30,
  total_rail_records INTEGER NOT NULL DEFAULT 0,
  matched_count INTEGER NOT NULL DEFAULT 0,
  exception_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED')),
  triggered_by TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS reconciliation_statement_lines (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES reconciliation_runs(id),
  tenant_id TEXT NOT NULL,
  rail TEXT NOT NULL,
  external_ref TEXT NOT NULL,
  transfer_id TEXT,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  rail_status TEXT NOT NULL,
  value_date TEXT NOT NULL,
  raw_fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_recon_lines_no_update
BEFORE UPDATE ON reconciliation_statement_lines
BEGIN
  SELECT RAISE(ABORT, 'reconciliation_statement_lines is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_recon_lines_no_delete
BEFORE DELETE ON reconciliation_statement_lines
BEGIN
  SELECT RAISE(ABORT, 'reconciliation_statement_lines is append-only');
END;

CREATE TABLE IF NOT EXISTS reconciliation_exceptions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES reconciliation_runs(id),
  tenant_id TEXT NOT NULL,
  rail TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (classification IN (
    'AMOUNT_MISMATCH',
    'CURRENCY_MISMATCH',
    'MISSING_IN_LEDGER',
    'MISSING_ON_RAIL',
    'DUPLICATE_RAIL_ENTRY',
    'STATE_DIVERGENCE'
  )),
  severity TEXT NOT NULL CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  transfer_id TEXT,
  external_ref TEXT,
  expected_amount_minor INTEGER,
  actual_amount_minor INTEGER,
  currency TEXT,
  details TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'ADJUSTMENT_POSTED', 'FALSE_POSITIVE', 'ESCALATED')),
  resolution_note TEXT,
  adjustment_entry_id TEXT REFERENCES journal_entries(id),
  resolved_by TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS compliance_holds (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  transfer_id TEXT NOT NULL REFERENCES transfers(id),
  rule_code TEXT NOT NULL,
  risk_score INTEGER NOT NULL CHECK (risk_score BETWEEN 0 AND 100),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'APPROVED', 'REJECTED')),
  decided_by TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE TABLE IF NOT EXISTS pii_records (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  field_name TEXT NOT NULL,
  key_id TEXT NOT NULL,
  ciphertext_b64 TEXT NOT NULL,
  iv_b64 TEXT NOT NULL,
  auth_tag_b64 TEXT NOT NULL,
  blind_index_hex TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, subject_type, subject_id, field_name)
);

CREATE TABLE IF NOT EXISTS audit_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  payload_redacted_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is strictly append-only; UPDATE is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is strictly append-only; DELETE is forbidden');
END;

CREATE TABLE IF NOT EXISTS revoked_tokens (
  jti TEXT PRIMARY KEY,
  revoked_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  reason TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS request_nonces (
  actor_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (actor_id, nonce)
);
