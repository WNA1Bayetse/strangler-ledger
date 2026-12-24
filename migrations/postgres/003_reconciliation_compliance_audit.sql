-- StranglerLedger Migration 003: Reconciliation, Compliance Holds, PII Vault & Hash-Chained Audit Log (PostgreSQL 16+)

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
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS reconciliation_statement_lines (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES reconciliation_runs(id),
  tenant_id TEXT NOT NULL,
  rail TEXT NOT NULL,
  external_ref TEXT NOT NULL,
  transfer_id TEXT,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  rail_status TEXT NOT NULL,
  value_date TEXT NOT NULL,
  raw_fingerprint TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_recon_lines_external_ref ON reconciliation_statement_lines (rail, external_ref);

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
  expected_amount_minor BIGINT,
  actual_amount_minor BIGINT,
  currency CHAR(3),
  details TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'ADJUSTMENT_POSTED', 'FALSE_POSITIVE', 'ESCALATED')),
  resolution_note TEXT,
  adjustment_entry_id TEXT REFERENCES journal_entries(id),
  resolved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_recon_exceptions_open ON reconciliation_exceptions (tenant_id, status, severity);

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
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_compliance_holds_status ON compliance_holds (tenant_id, status, created_at DESC);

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
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, subject_type, subject_id, field_name)
);

CREATE INDEX IF NOT EXISTS idx_pii_blind_index ON pii_records (tenant_id, field_name, blind_index_hex);

CREATE TABLE IF NOT EXISTS audit_events (
  seq BIGSERIAL PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  payload_redacted_json JSONB NOT NULL,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_audit_events_immutable ON audit_events;
CREATE TRIGGER trg_audit_events_immutable
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();

DROP TRIGGER IF EXISTS trg_recon_lines_immutable ON reconciliation_statement_lines;
CREATE TRIGGER trg_recon_lines_immutable
  BEFORE UPDATE OR DELETE ON reconciliation_statement_lines
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
