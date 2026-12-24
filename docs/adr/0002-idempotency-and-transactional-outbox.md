# ADR-0002: Strict Idempotency and Transactional Outbox Pattern

- **Status:** Accepted
- **Date:** 2026-12-24
- **Owners:** Transfers & Platform Team

## Context

In distributed payment systems, clients time out, mobile networks retry, partner webhooks redeliver, and message brokers guarantee *at-least-once* delivery. Calling an external payment rail or publishing to a broker directly inside a DB transaction creates dual-write failures (money posted locally with no rail dispatch, or rail dispatched with no local record).

## Decision

1. **Mandatory `Idempotency-Key` header** on all state-changing and money-movement API endpoints (`POST /api/v1/ledger/entries`, `POST /api/v1/transfers`, `POST /api/v1/reconciliation/runs`, `POST /api/v1/compliance/holds/:id/decision`).
2. **Scoped uniqueness + payload fingerprint:** `idempotency_keys` is uniquely indexed on `(tenant_id, endpoint, idempotency_key)` and stores the SHA-256 hash of the canonicalized request body alongside the committed HTTP status and response JSON.
   - Same key + same payload hash → return the stored response with `Idempotent-Replayed: true` (never re-execute side effects).
   - Same key + different payload hash → reject with `409 Conflict` (`IDEMPOTENCY_KEY_PAYLOAD_MISMATCH`).
   - Same key while previous request is `IN_PROGRESS` → reject with `409 Conflict` (`IDEMPOTENCY_REQUEST_IN_FLIGHT`) or prompt retry with backoff.
3. **Transactional Outbox:** State mutations (journal entry + transfer record + idempotency completion + audit entry + `outbox_events` row) commit atomically inside **one** ACID database transaction.
4. **Polling Relay Worker:** A separate worker claims `PENDING` outbox rows using atomic leases (`FOR UPDATE SKIP LOCKED` in PostgreSQL; atomic conditional claim in SQLite), processes downstream rail dispatch / reconciliation / webhook handlers, and enforces **consumer-side idempotency** via `processed_events(consumer_name, event_id)`.
5. **Bounded Retries + DLQ:** Failed events retry with exponential backoff up to `max_attempts`, then transition to `DEAD_LETTER` for operator inspection and safe replay.

## Consequences

- **Positive:** Eliminates dual-write anomalies and double-posting under retries or crashes.
- **Negative:** Slight eventual-consistency lag (typically milliseconds–seconds) between API `202 Accepted` and partner-rail submission.
- **Failure Mode:** Worker stall causes outbox backlog; mitigated by lease expiry, queue-age alert (`outbox_oldest_pending_seconds`), and replay runbook.
