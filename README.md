# StranglerLedger

An event-driven **Double-Entry Ledger, Reconciliation, and Compliance Control Plane** designed to sit cleanly on top of licensed payment and banking partner rails using the Strangler Fig pattern.

> **Status:** Bootstrapped — active vertical-slice implementation in progress.

## Architecture Overview

- **Ledger Core** (`src/modules/ledger`): Append-only journal entries and postings with integer minor units, explicit ISO 4217 currency, DB-enforced immutability triggers, and derived balances (no mutable balance columns).
- **Transfers & Orchestration** (`src/modules/transfers`): Idempotent transfer state machine with two-phase clearing holds and transactional outbox event recording.
- **Legacy & Partner-Rail Adapters** (`src/modules/rails`): Anti-corruption layer supporting legacy/modern adapters, canary cohort routing, shadow dual-write mode, and instant rollback.
- **Outbox & Consumer Worker** (`src/worker`): Leased outbox relay with exponential backoff, dead-letter queue (DLQ), and idempotent consumer deduplication.
- **Reconciliation Engine** (`src/modules/reconciliation`): Matches internal ledger/transfer records against partner-rail settlement statements, flagging mismatches, currency divergences, duplicates, orphan entries, and stuck states.
- **Compliance & Audit** (`src/modules/compliance`): KYC/AML screening & holds, AES-256-GCM envelope encryption + blind indexes for PII, recursive log redaction, hash-chained tamper-evident audit trail, and compliance mapping config (`PCI DSS v4.0`, `GDPR`, `SOC 2`, `PSD2`).
- **Auth & API Gateway** (`src/modules/auth`, `src/api`): Short-lived JWT auth, RBAC/least-privilege scopes, IDOR/BOLA tenant isolation, rate limiting, and nonce/timestamp replay protection.

## Architecture Decision Records

- [ADR-0001: Immutable Double-Entry Event Ledger](docs/adr/0001-immutable-double-entry-ledger.md)
- [ADR-0002: Strict Idempotency and Transactional Outbox Pattern](docs/adr/0002-idempotency-and-transactional-outbox.md)
- [ADR-0003: Strangler-Fig Anti-Corruption Layer](docs/adr/0003-strangler-fig-partner-rail-adapters.md)
- [ADR-0004: Auth, RBAC, Replay Protection & Compliance Boundaries](docs/adr/0004-auth-rbac-and-compliance-boundaries.md)
- [ADR-0005: Dual-Engine Persistence Strategy (PostgreSQL + SQLite)](docs/adr/0005-dual-db-strategy-postgres-and-sqlite.md)
- [ADR-0006: Reconciliation Matching & Exception Resolution Model](docs/adr/0006-reconciliation-matching-and-exception-model.md)

## Branch Protection & Change Control

See [docs/branch-protection.md](docs/branch-protection.md) and `.github/CODEOWNERS`.
