# ADR-0003: Strangler-Fig Anti-Corruption Layer for Partner & Legacy Rails

- **Status:** Accepted
- **Date:** 2026-12-24
- **Owners:** Architecture & Integrations Team

## Context

Licensed banking/payment partner rails and legacy core banking systems expose inconsistent schemas, status codes, cut-off windows, and error semantics. Big-bang core rewrites create unacceptable outage and reconciliation risk.

## Decision

1. Isolate every external rail behind a strict **Anti-Corruption Layer (ACL)** interface (`PaymentRailAdapter`):
   - `submitTransfer(cmd: RailTransferCommand): Promise<RailSubmissionResult>`
   - `fetchSettlementStatement(window): Promise<RailSettlementRecord[]>`
   - `healthCheck(): Promise<RailHealthStatus>`
2. Provide two reference adapters behind the port:
   - `ModernPartnerRailAdapter` (simulated REST/ISO-20022-inspired partner banking rail with structured rejection codes and idempotent submission tokens).
   - `LegacyCoreRailAdapter` (simulated batch/SOAP-like legacy gateway with fixed-width/legacy status mapping, higher latency, and occasional duplicate/delayed acknowledgements).
3. Route traffic through `StranglerRailRouter` supporting:
   - `LEGACY_ONLY` — safe baseline / instant rollback switch
   - `SHADOW_DUAL_WRITE` — primary executes on legacy (or modern) while shadow adapter receives a non-settlement dry-run for parity comparison and diff logging
   - `CANARY_PERCENT` — deterministic cohort routing by `SHA-256(accountId) % 100 < canaryPercent` (never random per request, preserving account affinity)
   - `MODERN_ONLY` — post-cutover target state
4. Normalize rail outcomes into canonical domain states (`SUBMITTED`, `SETTLED`, `FAILED`, `TIMEOUT_UNKNOWN`), treating network timeouts as **`UNKNOWN`** (reconcile before retry!) rather than blind failures that risk double-payouts.

## Consequences

- **Positive:** Incremental modernization with instant kill-switch rollback and zero leakage of vendor quirks into Ledger Core.
- **Negative:** Maintaining parity tests and shadow diff monitors adds operational overhead during migration.
