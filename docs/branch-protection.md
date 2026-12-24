# Branch Protection & Change-Control Policy

StranglerLedger treats change control on `main` as a **SOC 2 CC8.1** and **PCI DSS v4.0 Requirement 6.5** engineering control. No commit that affects money movement, balance derivation, database migrations, authentication, or compliance boundaries should land on `main` unreviewed.

## Required `main` Branch Ruleset

| Rule | Setting | Control Objective |
| --- | --- | --- |
| Pull request required | Enabled | Prevent direct pushes to `main` |
| Minimum approving reviews | `2` (for prod orgs; `1` while solo repo) | Dual control / four-eyes principle |
| Require review from Code Owners | Enabled (`.github/CODEOWNERS`) | Mandatory secondary review on ledger, transfers, migrations, auth, compliance, and IaC |
| Dismiss stale reviews on new commits | Enabled | Prevent unreviewed follow-up pushes after approval |
| Require status checks to pass | Enabled (strict / up to date) | `Build, Typecheck & SQLite Tests`, `PostgreSQL 16 ACID & Concurrency Tests`, `Container Build Check`, `CodeQL SAST (JS/TS)`, `Dependency Audit (SCA)`, `IaC & Dockerfile Security Linting` |
| Require signed commits | Enabled | Cryptographic commit provenance |
| Require linear history (or merge commits via PR only) | Enabled | Clean auditability of changes |
| Require conversation resolution | Enabled | Ensure review findings are addressed |
| Block force pushes & deletions | Enabled | Preserve immutable git audit trail |
| Include administrators | Enabled | Eliminate silent break-glass bypasses (document emergency override in runbook) |

## Applying via Automation

> **Note:** GitHub branch protection rulesets require repository admin access via the GitHub API (`repo` / `administration:write` scope). On private repositories under personal Free plans, GitHub restricts server-side enforcement of some rulesets—upgrade to GitHub Pro/Team/Enterprise for server-side enforcement.

- **POSIX / Bash:** `./scripts/configure-branch-protection.sh WNA1Bayetse strangler-ledger`
- **Windows / PowerShell:** `./scripts/configure-branch-protection.ps1 -Owner WNA1Bayetse -Repo strangler-ledger`

Both scripts are idempotent and dry-run safe when `DRY_RUN=1` / `-DryRun` is passed.

## Emergency Break-Glass Procedure

1. Open an incident ticket referencing severity and affected rails.
2. Temporarily relax the ruleset only with VP Engineering / Security Lead approval (time-boxed to ≤ 2 hours).
3. Record the override reason, approver, commit SHA, and rollback plan in the audit log.
4. Re-apply the ruleset via script immediately after remediation and open a post-incident retrospective PR within 24 hours.
