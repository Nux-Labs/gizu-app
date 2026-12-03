terraform {
  required_version = ">= 1.11.0, < 2.0.0"
  required_providers {
    aws = { source = "hashicorp/aws", version = "~> 6.0" }
  }
  # Shares the landing state bucket (deploy/landing/infra/operator.backend.hcl).
  backend "s3" {
    key          = "brand-certificate/terraform.tfstate"
    region       = "eu-central-1"
    encrypt      = true
    use_lockfile = true
  }
}
provider "aws" {
  region              = "us-east-1"
  allowed_account_ids = [var.aws_account_id]
  default_tags { tags = { Project = "gizu-brand", ManagedBy = "OpenTofu", Owner = var.owner } }
}
