variable "aws_region" {
  description = "Primary AWS region for StranglerLedger infrastructure"
  type        = string
  default     = "eu-west-1"
}

variable "environment" {
  description = "Deployment environment (dev, staging, prod)"
  type        = string
  default     = "prod"

  validation {
    condition     = contains(["dev", "staging", "prod"], var.environment)
    error_message = "environment must be one of: dev, staging, prod."
  }
}

variable "vpc_cidr" {
  description = "CIDR block for the isolated StranglerLedger VPC"
  type        = string
  default     = "10.42.0.0/16"
}

variable "db_instance_class" {
  description = "RDS PostgreSQL instance class"
  type        = string
  default     = "db.t4g.medium"
}

variable "db_name" {
  description = "PostgreSQL database name"
  type        = string
  default     = "strangler_ledger"
}

variable "db_master_username" {
  description = "PostgreSQL master username (password managed by RDS + Secrets Manager)"
  type        = string
  default     = "strangler_admin"
  sensitive   = true
}

variable "kms_admin_arn" {
  description = "IAM principal ARN authorized to administer the StranglerLedger KMS keys"
  type        = string
}
