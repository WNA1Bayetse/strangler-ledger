output "vpc_id" {
  description = "Isolated StranglerLedger VPC ID"
  value       = aws_vpc.ledger.id
}

output "rds_endpoint" {
  description = "Private RDS PostgreSQL 16 endpoint"
  value       = aws_db_instance.ledger.endpoint
}

output "data_kms_key_arn" {
  description = "KMS CMK ARN for ledger database & secret encryption"
  value       = aws_kms_key.ledger_data.arn
}

output "pii_kms_key_arn" {
  description = "KMS CMK ARN wrapping PII envelope DEKs"
  value       = aws_kms_key.pii_envelope.arn
}

output "jwt_secret_arn" {
  description = "Secrets Manager ARN for JWT signing material"
  value       = aws_secretsmanager_secret.jwt_signing.arn
}
