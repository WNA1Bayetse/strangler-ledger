# ADR-0005: Dual-Engine Persistence Strategy (PostgreSQL Primary + SQLite ACID Mirror)

- **Status:** Accepted
- **Date:** 2026-12-24
- **Owners:** Platform Engineering

## Context

PostgreSQL 16+ is the production target for StranglerLedger because of `SERIALIZABLE` transactions, row-level locks (`FOR UPDATE SKIP LOCKED`), partial unique indexes, role-based `REVOKE UPDATE, DELETE`, and mature backup/PITR tooling. However, local developer machines and lightweight sandboxed environments may not have a live Docker/PostgreSQL daemon running.

## Decision

Define a strict `LedgerStore` port in `src/infrastructure/db/types.ts` with two full SQL implementations:

1. **`PostgresLedgerStore`** (production, Docker Compose, GitHub Actions CI `postgres-integration` job): uses `migrations/postgres/*.sql`, `pg` pool, `SERIALIZABLE`/`READ COMMITTED` transactions with row-level locks, `FOR UPDATE SKIP LOCKED` outbox leasing, and database-level immutability + deferred balance constraint triggers.
2. **`SqliteLedgerStore`** (zero-setup local dev & fast unit/integration tests using Node 24 built-in `node:sqlite`): uses `migrations/sqlite/001_schema.sql` with WAL mode, `BEGIN IMMEDIATE` serialization, `UNIQUE` constraints for idempotency keys, and `BEFORE UPDATE`/`BEFORE DELETE` immutability triggers.

## Trade-offs & Explicit Risks

- SQL dialect drift between PostgreSQL and SQLite is a real risk.
- **Mitigation:** CI runs **both** suites on every PR—SQLite for fast feedback and **real PostgreSQL 16** for authoritative concurrency, trigger, locking, and migration verification. PostgreSQL behavior is always canonical when they differ.
