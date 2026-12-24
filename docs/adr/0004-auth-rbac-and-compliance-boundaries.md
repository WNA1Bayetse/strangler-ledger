# ADR-0004: Auth, RBAC, Replay Protection & Compliance-by-Design Boundaries

- **Status:** Accepted
- **Date:** 2026-12-24
- **Owners:** Security & Compliance Team

## Context

A control plane handling balances, transfers, PII, and audit evidence is a high-value target for privilege escalation, IDOR/BOLA, replay attacks, and inadvertent PII leakage into logs or databases.

## Decision

1. **Short-lived JWT tokens (`HS256` with configurable signing key; RS256/ES256 KMS-backed in prod):** Default TTL ≤ 15 minutes (`900s`), strict `iss`, `aud`, `exp`, `iat`, `jti` validation, and server-side revocation / `jti` replay-cache support.
2. **RBAC + Least-Privilege Scopes:** Every route requires explicit scopes (`ledger:read`, `ledger:write`, `transfers:read`, `transfers:write`, `recon:read`, `recon:write`, `compliance:read`, `compliance:review`, `audit:read`, `admin:routing`). Roles map deterministically to minimal scope sets (e.g., `treasury_operator`, `compliance_officer`, `recon_analyst`, `auditor_readonly`, `service_worker`, `platform_admin`).
3. **IDOR/BOLA Protection:** Every tenant-scoped read/write checks `principal.tenantId === resource.tenantId` (unless explicitly holding cross-tenant `platform:cross_tenant` scope with audit logging). Cross-tenant resource probes return `404` or `403` without leaking existence metadata.
4. **Rate Limiting & Replay Protection:** Sliding-window rate limiter per principal/IP + optional `X-Request-Timestamp` / `X-Request-Nonce` replay window enforcement on privileged money-movement endpoints.
5. **PII Encryption & Redaction Boundary:** Sensitive fields (counterparty names, tax IDs, IBAN/account numbers, emails) are encrypted using **AES-256-GCM envelope encryption** (versioned `keyId`, random 96-bit IV, authenticated tag) before persistence, paired with HMAC-SHA256 blind indexes for exact-match lookup. Structured logging passes through a recursive redactor masking PAN/IBAN/SSN/email/token keys.
6. **Tamper-Evident Audit Chain:** Every sensitive action appends a row to `audit_events` linking `prev_hash` → `entry_hash = SHA256(prev_hash || canonicalPayload)`.
7. **Compliance Mapping as Code:** `config/compliance-controls.json` maps concrete **PCI DSS v4.0**, **GDPR**, **SOC 2 Type II**, and **PSD2/Open Banking** controls to repository modules and automated tests, validated in CI (`npm run lint:compliance`).

## Consequences

- **Positive:** Security and compliance posture are continuously enforced in code and CI, not just slide decks.
- **Negative:** Key rotation and short token TTLs require disciplined secret management (addressed via AWS KMS / Secrets Manager in Terraform templates).
