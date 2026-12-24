terraform {
  required_version = ">= 1.9.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.75"
    }
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Application = "StranglerLedger"
      Environment = var.environment
      ManagedBy   = "Terraform"
      DataClass   = "Restricted-Financial-PII"
    }
  }
}
