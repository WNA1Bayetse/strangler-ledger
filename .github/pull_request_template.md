## Summary

<!-- What changed and why? Link the issue/ticket and relevant ADR(s). -->

## Change Classification

- [ ] Ledger Core / Balance Derivation (double-entry invariant impact)
- [ ] Money Movement / Transfers / Partner-Rail Adapter
- [ ] Reconciliation Engine
- [ ] Auth / RBAC / Rate Limiting / Replay Protection
- [ ] Compliance / KYC-AML / PII Encryption / Audit Chain
- [ ] Database Migration (backward-compatible / expand-contract)
- [ ] Infrastructure / CI / Security Policy
- [ ] Docs / ADRs / Operator UI only

## Fintech Safety Checklist

- [ ] No mutable balance columns introduced; balances remain strictly derived from append-only postings.
- [ ] All state-changing and money-movement endpoints enforce `Idempotency-Key` with request-hash conflict checks.
- [ ] Integer minor units + explicit ISO 4217 currency used (no floating-point arithmetic).
- [ ] Tenant/account ownership (IDOR/BOLA) and least-privilege scopes verified.
- [ ] No PII/PAN/secrets logged or stored in plaintext; encryption/redaction boundaries preserved.
- [ ] Relevant ADRs and `config/compliance-controls.json` mappings updated if controls changed.
- [ ] Unit, idempotency, concurrency, and integration tests pass locally and in CI.

## Rollback / Runbook Impact

<!-- Describe rollback safety, feature-flag/strangler fallback, and any runbook updates. -->
