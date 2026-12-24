data "aws_availability_zones" "available" {
  state = "available"
}

resource "aws_vpc" "ledger" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = {
    Name = "strangler-ledger-${var.environment}-vpc"
  }
}

resource "aws_subnet" "private_db" {
  count             = 2
  vpc_id            = aws_vpc.ledger.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 8, count.index + 10)
  availability_zone = data.aws_availability_zones.available.names[count.index]

  map_public_ip_on_launch = false

  tags = {
    Name = "strangler-ledger-${var.environment}-db-${count.index}"
    Tier = "Database-Isolated"
  }
}

resource "aws_subnet" "private_app" {
  count             = 2
  vpc_id            = aws_vpc.ledger.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 8, count.index + 20)
  availability_zone = data.aws_availability_zones.available.names[count.index]

  map_public_ip_on_launch = false

  tags = {
    Name = "strangler-ledger-${var.environment}-app-${count.index}"
    Tier = "Application-Private"
  }
}

resource "aws_default_security_group" "default" {
  vpc_id = aws_vpc.ledger.id
  # Explicitly empty ingress/egress blocks harden the default SG
}

resource "aws_security_group" "app" {
  name        = "strangler-ledger-${var.environment}-app"
  description = "Security group for StranglerLedger API & outbox worker tasks"
  vpc_id      = aws_vpc.ledger.id

  egress {
    description = "Outbound PostgreSQL to isolated DB SG only"
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = [for s in aws_subnet.private_db : s.cidr_block]
  }

  egress {
    description = "Outbound HTTPS to KMS, Secrets Manager, and partner rails"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "db" {
  name        = "strangler-ledger-${var.environment}-db"
  description = "Isolated PostgreSQL security group allowing app SG only"
  vpc_id      = aws_vpc.ledger.id

  ingress {
    description     = "PostgreSQL strictly from StranglerLedger app tasks"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.app.id]
  }
}
