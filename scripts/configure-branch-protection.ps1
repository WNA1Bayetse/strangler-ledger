[CmdletBinding()]
param(
  [string]$Owner = "WNA1Bayetse",
  [string]$Repo = "strangler-ledger",
  [string]$Branch = "main",
  [int]$Approvals = 2,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
  Write-Error "GitHub CLI (gh) is required. Install from https://cli.github.com/ and run 'gh auth login'."
  exit 1
}

$payload = @{
  required_status_checks = @{
    strict   = $true
    contexts = @(
      "Build, Typecheck & SQLite Tests",
      "PostgreSQL 16 ACID & Concurrency Tests",
      "Container Build Check",
      "CodeQL SAST (JS/TS)",
      "Dependency Audit (SCA)",
      "IaC & Dockerfile Security Linting"
    )
  }
  enforce_admins = $true
  required_pull_request_reviews = @{
    dismiss_stale_reviews          = $true
    require_code_owner_reviews     = $true
    required_approving_review_count = $Approvals
    require_last_push_approval     = $true
  }
  restrictions                     = $null
  required_conversation_resolution = $true
  allow_force_pushes               = $false
  allow_deletions                  = $false
} | ConvertTo-Json -Depth 5

if ($DryRun) {
  Write-Host "[DRY RUN] Would PUT /repos/$Owner/$Repo/branches/$Branch/protection with:"
  Write-Host $payload
  exit 0
}

Write-Host "Applying branch protection rules to $Owner/$Repo@$Branch..."
$payload | gh api `
  --method PUT `
  -H "Accept: application/vnd.github+json" `
  "/repos/$Owner/$Repo/branches/$Branch/protection" `
  --input -

Write-Host "Branch protection applied successfully."
