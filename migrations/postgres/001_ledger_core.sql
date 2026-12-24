-- StranglerLedger Migration 001: Immutable Double-Entry Ledger Core (PostgreSQL 16+)
-- INVARIANT: No mutable balance columns exist anywhere in this schema.
-- Balances are strictly derived from append-only postings.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE')),
  currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'FROZEN', 'CLOSED')),
  allow_overdraft BOOLEAN NOT NULL DEFAULT FALSE,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, code)
);

CREATE INDEX IF NOT EXISTS idx_accounts_tenant ON accounts (tenant_id, status);

CREATE TABLE IF NOT EXISTS journal_entries (
  seq BIGSERIAL UNIQUE NOT NULL,
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  reference TEXT NOT NULL,
  description TEXT NOT NULL,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('STANDARD', 'TRANSFER_HOLD', 'TRANSFER_SETTLE', 'TRANSFER_RELEASE', 'REVERSAL', 'ADJUSTMENT', 'FEE', 'OPENING')),
  reverses_entry_id TEXT REFERENCES journal_entries(id),
  idempotency_key TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  posted_by TEXT NOT NULL,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, reference)
);

CREATE INDEX IF NOT EXISTS idx_journal_entries_tenant_posted ON journal_entries (tenant_id, posted_at DESC);

CREATE TABLE IF NOT EXISTS postings (
  seq BIGSERIAL UNIQUE NOT NULL,
  id TEXT PRIMARY KEY,
  journal_entry_id TEXT NOT NULL REFERENCES journal_entries(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  tenant_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_postings_account ON postings (account_id, currency, seq);
CREATE INDEX IF NOT EXISTS idx_postings_entry ON postings (journal_entry_id);
CREATE INDEX IF NOT EXISTS idx_postings_tenant_currency ON postings (tenant_id, currency);

-- Enforce strict append-only immutability on journal_entries and postings
CREATE OR REPLACE FUNCTION reject_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Ledger table % is strictly append-only; % is forbidden. Post a compensating reversal entry instead.',
    TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_journal_entries_immutable ON journal_entries;
CREATE TRIGGER trg_journal_entries_immutable
  BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();

DROP TRIGGER IF EXISTS trg_postings_immutable ON postings;
CREATE TRIGGER trg_postings_immutable
  BEFORE UPDATE OR DELETE ON postings
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();

-- Enforce balanced double-entry per journal entry and currency at COMMIT time
CREATE OR REPLACE FUNCTION check_journal_entry_balanced()
RETURNS TRIGGER AS $$
DECLARE
  posting_count INTEGER;
  imbalanced_currency TEXT;
  imbalance_delta NUMERIC;
BEGIN
  SELECT COUNT(*) INTO posting_count
  FROM postings
  WHERE journal_entry_id = NEW.journal_entry_id;

  IF posting_count < 2 THEN
    RAISE EXCEPTION 'Journal entry % must contain at least 2 postings (found %)',
      NEW.journal_entry_id, posting_count;
  END IF;

  SELECT currency, SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE -amount_minor END)
    INTO imbalanced_currency, imbalance_delta
  FROM postings
  WHERE journal_entry_id = NEW.journal_entry_id
  GROUP BY currency
  HAVING SUM(CASE WHEN direction = 'DEBIT' THEN amount_minor ELSE -amount_minor END) <> 0
  LIMIT 1;

  IF imbalanced_currency IS NOT NULL THEN
    RAISE EXCEPTION 'Journal entry % is unbalanced for currency % (debit-credit delta = %)',
      NEW.journal_entry_id, imbalanced_currency, imbalance_delta;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_postings_balanced ON postings;
CREATE CONSTRAINT TRIGGER trg_postings_balanced
  AFTER INSERT ON postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_journal_entry_balanced();
