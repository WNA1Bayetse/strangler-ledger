-- StranglerLedger Migration 002: Idempotency Keys, Transfers, Outbox & Consumer Deduplication (PostgreSQL 16+)

CREATE TABLE IF NOT EXISTS idempotency_keys (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED')),
  response_status INTEGER,
  response_body_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, endpoint, idempotency_key)
);

CREATE TABLE IF NOT EXISTS transfers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  source_account_id TEXT NOT NULL REFERENCES accounts(id),
  destination_account_id TEXT NOT NULL REFERENCES accounts(id),
  clearing_account_id TEXT NOT NULL REFERENCES accounts(id),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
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
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_transfers_status_updated ON transfers (status, updated_at);
CREATE INDEX IF NOT EXISTS idx_transfers_rail_ref ON transfers (rail_reference) WHERE rail_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_transfers_tenant_created ON transfers (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'LEASED', 'PUBLISHED', 'DEAD_LETTER')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  leased_by TEXT,
  lease_expires_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_outbox_claimable ON outbox_events (status, next_attempt_at, created_at)
  WHERE status IN ('PENDING', 'LEASED');

CREATE TABLE IF NOT EXISTS processed_events (
  consumer_name TEXT NOT NULL,
  event_id TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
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
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO routing_config (id, mode, canary_percent, shadow_primary, updated_by)
VALUES (1, 'SHADOW_DUAL_WRITE', 25, 'LEGACY_CORE', 'system')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS shadow_comparison_logs (
  id TEXT PRIMARY KEY,
  transfer_id TEXT NOT NULL REFERENCES transfers(id),
  primary_rail TEXT NOT NULL,
  shadow_rail TEXT NOT NULL,
  primary_status TEXT NOT NULL,
  shadow_status TEXT NOT NULL,
  matched BOOLEAN NOT NULL,
  diff_summary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
