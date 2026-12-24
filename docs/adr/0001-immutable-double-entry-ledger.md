# ADR-0001: Immutable Double-Entry Event Ledger (No Mutable Balances)

- **Status:** Accepted
- **Date:** 2026-12-24
- **Owners:** Ledger Core Team

## Context

Fintech platforms commonly suffer from silent drift, race conditions, and un-auditable adjustments when account balances are stored as mutable `DECIMAL` columns updated via `UPDATE accounts SET balance = balance - $1`. Regulatory audits (SOC 2, PCI DSS, financial statement audits, PSD2 dispute resolution) require provable lineage from every balance back to signed, immutable postings.

## Decision

1. **No mutable balance columns** exist anywhere in the schema (`accounts` holds only metadata: `id`, `tenant_id`, `code`, `name`, `account_type`, `currency`, `status`, `created_at`).
2. Every financial event is recorded as an immutable **journal entry** (`journal_entries`) containing **≥ 2 postings** (`postings`) with strictly positive integer minor units (`amount_minor > 0`), explicit `currency` (ISO 4217), and `direction` (`DEBIT` or `CREDIT`).
3. **Zero-sum invariant per currency:** For every `journal_entry_id` and `currency`, `SUM(DEBIT) == SUM(CREDIT)`. Enforced both in domain validation and at the database boundary (deferred constraint trigger / atomic transaction verification).
4. **Immutability enforced at DB level:** `BEFORE UPDATE` and `BEFORE DELETE` triggers on `journal_entries` and `postings` reject mutations unconditionally. Corrections are **only** posted as new compensating/reversal journal entries referencing `reverses_entry_id`.
5. **Derived balances:** Current and historical ("as-of") balances are computed from postings using standard accounting normal-balance rules:
   - `ASSET`, `EXPENSE`: `SUM(DEBIT) - SUM(CREDIT)`
   - `LIABILITY`, `EQUITY`, `REVENUE`: `SUM(CREDIT) - SUM(DEBIT)`
6. **Integer minor units only:** All monetary values use `BIGINT` / JavaScript `bigint` minor units (e.g. cents for USD/EUR/GBP) to eliminate IEEE-754 floating-point rounding bugs.

## Consequences

- **Positive:** 100% auditable point-in-time balance reconstruction, zero lost updates, instant global trial-balance proof (`SUM(DEBIT) == SUM(CREDIT)`), clean regulatory defensibility.
- **Negative:** Read queries sum postings unless paired with derived snapshots.
- **Mitigation (future phase):** If hot accounts exceed millions of postings, introduce strictly rebuildable, non-authoritative `balance_snapshots` materialized checkpoints indexed by `last_entry_seq`, never used directly as the source of truth for invariants.
