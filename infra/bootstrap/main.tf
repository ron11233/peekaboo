# Creates the S3 bucket that holds the Terraform state of infra/env, then writes
# infra/backend.hcl for env.sh. Run once per AWS account; its own state stays local.
# infra/env.sh down never removes this bucket.

provider "aws" {
  region = "eu-north-1"

  default_tags {
    tags = {
      Project   = "peekaboo"
      ManagedBy = "terraform"
    }
  }
}

# Bucket names are global, so add a random part.
resource "random_id" "suffix" {
  byte_length = 4
}

resource "aws_s3_bucket" "state" {
  bucket = "peekaboo-tfstate-${random_id.suffix.hex}"
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket = aws_s3_bucket.state.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# Git-ignored: it names the bucket, which differs per operator.
resource "local_file" "backend" {
  filename        = "${path.module}/../backend.hcl"
  file_permission = "0644"
  content         = <<-EOT
    bucket = "${aws_s3_bucket.state.bucket}"
    region = "eu-north-1"
  EOT
}

output "state_bucket" {
  value = aws_s3_bucket.state.bucket
}
