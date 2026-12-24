# Application Secrets & Audit Log Archive (KMS-encrypted)

resource "aws_secretsmanager_secret" "jwt_signing" {
  name                    = "strangler-ledger/${var.environment}/jwt-signing-key"
  description             = "Short-lived JWT signing secret (rotate via automated Secrets Manager lambda)"
  kms_key_id              = aws_kms_key.ledger_data.arn
  recovery_window_in_days = 30
}

resource "aws_cloudwatch_log_group" "api" {
  name              = "/strangler-ledger/${var.environment}/api"
  retention_in_days = 365
  kms_key_id        = aws_kms_key.ledger_data.arn
}

resource "aws_cloudwatch_log_group" "worker" {
  name              = "/strangler-ledger/${var.environment}/worker"
  retention_in_days = 365
  kms_key_id        = aws_kms_key.ledger_data.arn
}
