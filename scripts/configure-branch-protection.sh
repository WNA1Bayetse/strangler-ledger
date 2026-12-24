#!/usr/bin/env bash
set -euo pipefail

OWNER="${1:-WNA1Bayetse}"
REPO="${2:-strangler-ledger}"
BRANCH="${3:-main}"
APPROVALS="${APPROVALS:-2}"
DRY_RUN="${DRY_RUN:-0}"

if ! command -v gh >/dev/null 2>&1; then
  echo "ERROR: GitHub CLI (gh) is required. Install from https://cli.github.com/ and run 'gh auth login'." >&2
  exit 1
fi

PAYLOAD="$(cat <<EOF
{
  "required_status_checks": {
    "strict": true,
    "contexts": [
      "Build, Typecheck & SQLite Tests",
      "PostgreSQL 16 ACID & Concurrency Tests",
      "Container Build Check",
      "CodeQL SAST (JS/TS)",
      "Dependency Audit (SCA)",
      "IaC & Dockerfile Security Linting"
    ]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": true,
    "required_approving_review_count": ${APPROVALS},
    "require_last_push_approval": true
  },
  "restrictions": null,
  "required_conversation_resolution": true,
  "allow_force_pushes": false,
  "allow_deletions": false
}
EOF
)"

if [[ "${DRY_RUN}" == "1" ]]; then
  echo "[DRY RUN] Would PUT /repos/${OWNER}/${REPO}/branches/${BRANCH}/protection with:"
  echo "${PAYLOAD}"
  exit 0
fi

echo "Applying branch protection rules to ${OWNER}/${REPO}@${BRANCH}..."
echo "${PAYLOAD}" | gh api \
  --method PUT \
  -H "Accept: application/vnd.github+json" \
  "/repos/${OWNER}/${REPO}/branches/${BRANCH}/protection" \
  --input -

echo "Branch protection applied successfully."
