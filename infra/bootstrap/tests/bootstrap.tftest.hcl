# The Terraform state bucket (ticket #31), checked against mock providers.
# Nothing is created, no file is written and no AWS credentials are needed.

mock_provider "aws" {}
mock_provider "random" {}
mock_provider "local" {}

run "r4_bucket_has_a_unique_peekaboo_name" {
  command = apply

  assert {
    condition     = startswith(aws_s3_bucket.state.bucket, "peekaboo-tfstate-") && length(aws_s3_bucket.state.bucket) > length("peekaboo-tfstate-")
    error_message = "[R4] The bucket name must be peekaboo-tfstate- followed by a random part."
  }
}

run "r4_bucket_is_versioned_encrypted_and_private" {
  command = apply

  assert {
    condition = (
      aws_s3_bucket_versioning.state.bucket == aws_s3_bucket.state.id &&
      aws_s3_bucket_versioning.state.versioning_configuration[0].status == "Enabled"
    )
    error_message = "[R4] The state bucket must be versioned."
  }

  assert {
    condition = (
      aws_s3_bucket_server_side_encryption_configuration.state.bucket == aws_s3_bucket.state.id &&
      anytrue([
        for r in aws_s3_bucket_server_side_encryption_configuration.state.rule :
        contains(["AES256", "aws:kms", "aws:kms:dsse"], r.apply_server_side_encryption_by_default[0].sse_algorithm)
      ])
    )
    error_message = "[R4] The state bucket must be encrypted."
  }

  assert {
    condition = (
      aws_s3_bucket_public_access_block.state.bucket == aws_s3_bucket.state.id &&
      aws_s3_bucket_public_access_block.state.block_public_acls == true &&
      aws_s3_bucket_public_access_block.state.block_public_policy == true &&
      aws_s3_bucket_public_access_block.state.ignore_public_acls == true &&
      aws_s3_bucket_public_access_block.state.restrict_public_buckets == true
    )
    error_message = "[R4] Public access to the state bucket must be blocked."
  }
}

run "r4_writes_backend_settings_for_env" {
  command = apply

  assert {
    condition     = basename(local_file.backend.filename) == "backend.hcl" && basename(dirname(abspath(local_file.backend.filename))) == "infra"
    error_message = "[R4] Bootstrap must write infra/backend.hcl."
  }

  assert {
    condition     = strcontains(local_file.backend.content, "bucket = \"${aws_s3_bucket.state.bucket}\"")
    error_message = "[R4] backend.hcl must name the state bucket."
  }

  assert {
    condition     = strcontains(local_file.backend.content, "region = \"eu-north-1\"")
    error_message = "[R4] backend.hcl must name the region eu-north-1."
  }
}
