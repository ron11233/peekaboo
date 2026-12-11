# The cloud base: the network and PostgreSQL on RDS. Run it with infra/env.sh up|down.

terraform {
  # The bucket comes from infra/backend.hcl, which infra/bootstrap writes.
  backend "s3" {
    key          = "env/terraform.tfstate"
    region       = "eu-north-1"
    encrypt      = true
    use_lockfile = true
  }
}

provider "aws" {
  region = "eu-north-1"

  default_tags {
    tags = {
      Project   = "peekaboo"
      ManagedBy = "terraform"
    }
  }
}
