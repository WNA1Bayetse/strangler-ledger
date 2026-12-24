# StranglerLedger

An event-driven **Double-Entry Ledger, Reconciliation, and Compliance Control Plane** built to sit safely on top of licensed payment and banking partner rails using the **Strangler Fig** pattern.

---

## Architecture

```mermaid
flowchart LR
  UI["Operator UI (Strict CSP)"] --> GW["API Gateway & Auth (JWT · RBAC · IDOR · Replay · Rate Limit)"]
  GW --> TXF["Transfers / Orchestration (Idempotency-Key)"]
  TXF --> CMP["Compliance & AML Checkpoint (PII AES-256-GCM · Hash Audit)"]
  TXF --> LED["Ledger Core (Append-Only Entries · Derived Balances)"]
  TXF --> OB["Transactional Outbox (Atomic Same-TX Write)"]
  OB --> WK["Outbox Relay Worker (Leased + SKIP LOCKED + DLQ)"]
  WK --> RT["Strangler Rail Router (Legacy · Shadow · Canary · Modern)"]
  RT --> LEG["Legacy Core Adapter"]
  RT --> MOD["Modern Partner Adapter"]
  REC["Reconciliation Engine"] --> LED
  REC --> TXF
  LED --> DB[("PostgreSQL 16+ (Primary) / SQLite (Local Dev)")]
```

### Non-Negotiable Fintech Invariants

1. **Zero mutable balance columns:** Balances are strictly derived from immutable `postings` (`ASSET`/`EXPENSE`: `debits - credits`; `LIABILITY`/`EQUITY`/`REVENUE`: `credits - debits`).
2. **Double-entry zero-sum per currency:** Every journal entry contains ≥ 2 postings with positive integer minor units (`BIGINT`) and `SUM(DEBIT) === SUM(CREDIT)`.
3. **Database-enforced immutability:** `BEFORE UPDATE`/`BEFORE DELETE` triggers block mutations on `journal_entries`, `postings`, `audit_events`, and `reconciliation_statement_lines`. Corrections require compensating reversal entries.
4. **Strict idempotency:** State-changing and money-movement APIs require `Idempotency-Key` scoped by `(tenant_id, endpoint, idempotency_key)` with SHA-256 request-body fingerprinting (`409 Conflict` if a key is reused with a mutated payload).
5. **Two-phase clearing holds:** Transfers debit the source account into a clearing suspense account immediately, preventing concurrent double-spends before partner-rail confirmation.
6. **Transactional outbox & consumer deduplication:** Outbox events commit inside the same ACID transaction as the ledger hold and transfer record. Workers lease with `FOR UPDATE SKIP LOCKED` (PG), retry with exponential backoff, route persistent failures to `DEAD_LETTER`, and deduplicate via `processed_events`.
7. **Tamper-evident audit & PII boundaries:** Counterparty PII is encrypted with **AES-256-GCM envelope encryption** + HMAC-SHA256 blind indexes; structured audit payloads pass through recursive PII/PAN redaction and link via a SHA-256 hash chain (`prev_hash` → `entry_hash`).

---

## Repository Layout

```text
strangler-ledger/
├── apps/operator-ui/public/     # Minimal dark-mode Operator Control Plane UI (zero inline scripts)
├── config/
│   └── compliance-controls.json # PCI DSS v4.0, GDPR, SOC 2, PSD2 mapping validated in CI
├── docs/
│   ├── adr/                     # ADR-0001 through ADR-0006
│   └── branch-protection.md     # SOC 2 CC8.1 / PCI 6.5 change-control policy
├── infra/terraform/             # Hardened AWS VPC, KMS CMKs, encrypted RDS PG 16, Secrets Manager
├── migrations/
│   ├── postgres/                # Canonical production & CI PostgreSQL 16+ DDL + triggers
│   └── sqlite/                  # Local dev ACID mirror DDL + immutability triggers
├── scripts/                     # Branch protection scripts (Bash & PowerShell)
├── src/
│   ├── api/server.ts            # Security-hardened HTTP API gateway + static UI host
│   ├── domain/                  # Minor-unit money math, canonical hashing, domain types/errors
│   ├── infrastructure/db/       # Dual-engine DatabaseClient (Postgres + FIFO-mutex SQLite)
│   ├── modules/
│   │   ├── auth/                # Short-lived HS256 JWT, RBAC scopes, IDOR, replay, rate limit
│   │   ├── compliance/          # KYC/AML screening, AES-256-GCM PII crypto, hash-chained audit
│   │   ├── ledger/              # Append-only journal posting, reversals, derived balances
│   │   ├── outbox/              # Idempotency guard, outbox leasing, backoff/DLQ, consumer dedup
│   │   ├── rails/               # ACL adapters (Legacy & Modern) + StranglerRailRouter
│   │   ├── reconciliation/      # Matching engine, anomaly flags, exception resolution
│   │   └── transfers/           # Two-phase transfer state machine
│   ├── scripts/                 # migrate, seed, start-demo, validate-compliance-map
│   ├── tests/                   # Unit, idempotency, concurrency, recon, compliance, PG CI suites
│   └── worker/outbox-worker.ts  # Relay worker entrypoint
├── .github/
│   ├── CODEOWNERS               # Mandatory review on money-movement & compliance paths
│   ├── dependabot.yml           # Weekly npm, Actions, Terraform, and Docker updates
│   └── workflows/               # ci.yml (unit + SQLite + PG16 + Docker) & security.yml (SAST/SCA/IaC)
├── Dockerfile                   # Multi-stage non-root Alpine container (api & worker targets)
└── docker-compose.yml           # postgres:16-alpine + migrate + api + worker
```

---

## Quickstart

### Option A: Zero-Dependency Local Demo (SQLite ACID Mirror + Operator UI)

```bash
npm ci
npm run build
npm run start:demo
```

Open **http://localhost:8080** — the demo automatically migrates, seeds realistic accounts/transfers/holds/reconciliation anomalies, and runs the outbox relay loop.

### Option B: Full Stack with PostgreSQL 16 (Docker Compose)

```bash
cp .env.example .env
docker compose up --build
```

### Verification Commands

```bash
npm run typecheck           # Strict TypeScript check
npm run build               # Compile to dist/
npm run lint:compliance     # Verify every file in config/compliance-controls.json exists
npm run test:unit           # Ledger, Auth/RBAC, Transfers, Reconciliation, Compliance
npm run test:integration    # SQLite concurrent double-spend race protection
# With PostgreSQL running:
DATABASE_URL=postgres://... DB_DRIVER=postgres npm run migrate
DATABASE_URL=postgres://... DB_DRIVER=postgres npm run test:postgres
```

---

## Key Architectural Trade-offs

| Decision | Benefit | Trade-off / Risk | Mitigation |
| --- | --- | --- | --- |
| Derived balances (no balance column) | Zero drift, full audit reconstruction | Aggregation cost on hot accounts | Future rebuildable `balance_snapshots` checkpoint indexed by `seq` |
| Transactional outbox + polling worker | Eliminates dual-write anomalies | Milliseconds–seconds dispatch lag | Monitor `outbox_oldest_pending_seconds`; scale horizontally with `SKIP LOCKED` |
| `TIMEOUT_UNKNOWN` state instead of auto-retry | Prevents double-payouts on 504 timeouts | Requires reconciliation before release | Automated SLA alerting + reconciliation matching against partner statements |
| Dual SQL engine (Postgres + SQLite) | Instant local verification without Docker | Potential SQL dialect drift | CI runs authoritative suite against real **PostgreSQL 16** on every PR (ADR-0005) |
| Zero-framework Operator UI | Tiny attack surface, strict CSP, zero bundler bloat | Manual DOM rendering | Simple, auditable control plane suited for internal ops |

---

## Failure Modes & Operational Runbooks

### 1. Outbox Backlog / Worker Stall
- **Symptom:** Transfers remain in `PENDING_RAIL`; `outbox_events` rows accumulate in `PENDING` or expired `LEASED`.
- **Action:** Inspect worker health & logs → verify DB connectivity → restart `worker` container → leases past `lease_expires_at` auto-reclaim safely with consumer deduplication (`processed_events`).

### 2. Dead-Letter Queue (DLQ) Event
- **Symptom:** Event reaches `status = 'DEAD_LETTER'` after 5 failed attempts.
- **Action:** Inspect `last_error` → fix downstream issue or partner outage → invoke `replayDeadLetter(eventId)` (safe due to deterministic partner rail references and consumer idempotency).

### 3. Transfer Stuck in `TIMEOUT_UNKNOWN`
- **Symptom:** Partner rail returned HTTP 504 / `RC=91`. Funds remain safely held in clearing.
- **Action:** **Never blindly retry payout.** Pull the next partner settlement statement → run reconciliation (`POST /api/v1/reconciliation/runs`). If settled on rail, call `POST /api/v1/transfers/:id/settle`. If confirmed absent past cutoff window, coordinate with partner support before posting a compensating release.

### 4. Rail Outage / Elevated Error Rate (Modern Partner)
- **Symptom:** Rising `FAILED` or `TIMEOUT_UNKNOWN` rates on `MODERN_PARTNER`.
- **Action:** Flip routing switch immediately via **Strangler Rails** tab or `PUT /api/v1/routing` with `{"mode":"LEGACY_ONLY"}`. Audited automatically in `audit_events`.

### 5. Trial Balance Drift or Broken Audit Hash Chain
- **Symptom:** `GET /api/v1/ledger/trial-balance` shows `netDeltaMinor != 0` or `GET /api/v1/audit/verify` returns `valid: false`.
- **Action:** **Page Security & Finance Lead immediately (SEV-1).** Freeze outbound payouts, snapshot DB for forensic preservation, and verify DB role permissions (`REVOKE UPDATE, DELETE`) and trigger status.

---

## Compliance & Delivery Governance

- **Regulatory control matrix:** [config/compliance-controls.json](config/compliance-controls.json) (PCI DSS v4.0, GDPR, SOC 2 Type II, PSD2/Open Banking) — verified in CI via `npm run lint:compliance`.
- **Branch protection & change control:** [docs/branch-protection.md](docs/branch-protection.md), `.github/CODEOWNERS`, and `scripts/configure-branch-protection.{sh,ps1}`.
- **ADRs:**
  - [ADR-0001: Immutable Double-Entry Event Ledger](docs/adr/0001-immutable-double-entry-ledger.md)
  - [ADR-0002: Strict Idempotency and Transactional Outbox](docs/adr/0002-idempotency-and-transactional-outbox.md)
  - [ADR-0003: Strangler-Fig Anti-Corruption Layer](docs/adr/0003-strangler-fig-partner-rail-adapters.md)
  - [ADR-0004: Auth, RBAC, Replay Protection & Compliance Boundaries](docs/adr/0004-auth-rbac-and-compliance-boundaries.md)
  - [ADR-0005: Dual-Engine Persistence Strategy](docs/adr/0005-dual-db-strategy-postgres-and-sqlite.md)
  - [ADR-0006: Reconciliation Matching & Exception Model](docs/adr/0006-reconciliation-matching-and-exception-model.md)

> **Security Note:** Default dev secrets in `.env.example` and `docker-compose.yml` are strictly for local sandboxes. Set `ENABLE_DEMO_TOKEN_ENDPOINT=false`, inject KMS/Secrets Manager keys for `JWT_SECRET`, `PII_MASTER_KEY`, and `PII_BLIND_INDEX_KEY`, and front the API with TLS termination and corporate OIDC/mTLS before production use.
