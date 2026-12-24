data "aws_caller_identity" "current" {}

data "aws_iam_policy_document" "kms_ledger_policy" {
  statement {
    sid    = "EnableRootAdmin"
    effect = "Allow"
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${data.aws_caller_identity.current.account_id}:root", var.kms_admin_arn]
    }
    actions   = ["kms:*"]
    resources = ["*"]
  }
}

resource "aws_kms_key" "ledger_data" {
  description             = "CMK encrypting StranglerLedger RDS PostgreSQL, backups, and Secrets Manager secrets"
  deletion_window_in_days = 30
  enable_key_rotation     = true
  policy                  = data.aws_iam_policy_document.kms_ledger_policy.json
}

resource "aws_kms_alias" "ledger_data" {
  name          = "alias/strangler-ledger-${var.environment}-data"
  target_key_id = aws_kms_key.ledger_data.key_id
}

resource "aws_kms_key" "pii_envelope" {
  description             = "CMK wrapping field-level AES-256-GCM DEKs for StranglerLedger PII vault"
  deletion_window_in_days = 30
  enable_key_rotation     = true
  policy                  = data.aws_iam_policy_document.kms_ledger_policy.json
}

resource "aws_kms_alias" "pii_envelope" {
  name          = "alias/strangler-ledger-${var.environment}-pii"
  target_key_id = aws_kms_key.pii_envelope.key_id
}
