# The PostgreSQL database of the cloud base (ticket #31), checked against a mock AWS provider.
# Nothing is created and no AWS credentials are needed.

mock_provider "aws" {
  mock_resource "aws_appautoscaling_policy" { defaults = { arn = "arn:aws:autoscaling:eu-north-1:000000000000:scalingPolicy:mock:resource/ecs/service/peekaboo/mock:policyName/mock" } }
  mock_resource "aws_iam_role" { defaults = { arn = "arn:aws:iam::000000000000:role/mock" } }
  mock_resource "aws_service_discovery_service" { defaults = { arn = "arn:aws:servicediscovery:eu-north-1:000000000000:service/srv-mock" } }
}

override_data {
  target = data.aws_availability_zones.available
  values = {
    names = ["eu-north-1a", "eu-north-1b", "eu-north-1c"]
  }
}

# RDS creates the master password secret; the mock stands in for its ARN.
override_resource {
  target = aws_db_instance.db
  values = {
    master_user_secret = [{
      kms_key_id    = "alias/aws/secretsmanager"
      secret_arn    = "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock"
      secret_status = "active"
    }]
  }
}

run "r5_database_is_not_public" {
  command = apply

  assert {
    condition     = aws_db_instance.db.publicly_accessible == false
    error_message = "[R5] The database must not be publicly accessible."
  }

  assert {
    condition     = aws_db_instance.db.db_subnet_group_name == aws_db_subnet_group.db.name
    error_message = "[R5] The database must use its own subnet group."
  }

  # Paired: the group holds exactly the private subnets, and none of the public ones.
  assert {
    condition     = toset(aws_db_subnet_group.db.subnet_ids) == toset(aws_subnet.private[*].id)
    error_message = "[R5] The database subnet group must hold the private subnets."
  }

  assert {
    condition     = length(setintersection(toset(aws_db_subnet_group.db.subnet_ids), toset(aws_subnet.public[*].id))) == 0
    error_message = "[R5] The database subnet group must not hold a public subnet."
  }

  assert {
    condition     = toset(aws_db_instance.db.vpc_security_group_ids) == toset([aws_security_group.db.id])
    error_message = "[R5] The database must use only the database security group."
  }
}

run "r6_database_settings" {
  command = apply

  assert {
    condition     = aws_db_instance.db.engine == "postgres" && aws_db_instance.db.engine_version == "18"
    error_message = "[R6] The database must be PostgreSQL 18."
  }

  assert {
    condition     = contains(["db.t4g.micro", "db.t4g.small"], aws_db_instance.db.instance_class)
    error_message = "[R6] The database must be db.t4g.micro (or db.t4g.small if micro cannot run 18)."
  }

  assert {
    condition = (
      aws_db_instance.db.allocated_storage == 20 &&
      aws_db_instance.db.storage_type == "gp3" &&
      aws_db_instance.db.storage_encrypted == true
    )
    error_message = "[R6] The database must have 20 GB of encrypted gp3 storage."
  }

  assert {
    condition     = aws_db_instance.db.multi_az == false
    error_message = "[R6] The database must be single-AZ."
  }

  assert {
    condition     = aws_db_instance.db.backup_retention_period == 1
    error_message = "[R6] Backups must be kept for 1 day."
  }

  assert {
    condition = (
      aws_db_instance.db.skip_final_snapshot == true &&
      aws_db_instance.db.deletion_protection == false
    )
    error_message = "[R6] Down must be able to delete the database: no final snapshot, no deletion protection."
  }

  assert {
    condition = (
      aws_db_instance.db.manage_master_user_password == true &&
      aws_db_instance.db.password == null &&
      aws_db_instance.db.password_wo == null
    )
    error_message = "[R6] RDS must manage the master password; Terraform must not set one."
  }

  assert {
    condition = (
      aws_db_instance.db.parameter_group_name == aws_db_parameter_group.db.name &&
      aws_db_parameter_group.db.family == "postgres18" &&
      anytrue([for p in aws_db_parameter_group.db.parameter : p.name == "rds.force_ssl" && p.value == "1"])
    )
    error_message = "[R6] The database must require SSL."
  }
}

run "r10_database_name_and_user" {
  command = apply

  assert {
    condition     = aws_db_instance.db.db_name == "peekaboo" && aws_db_instance.db.username == "peekaboo"
    error_message = "[R10] The database name and user must both be peekaboo."
  }
}

run "r9_outputs_for_later_tickets" {
  command = apply

  assert {
    condition     = output.vpc_id == aws_vpc.main.id
    error_message = "[R9] vpc_id must be output."
  }

  assert {
    condition = (
      output.public_subnet_ids == aws_subnet.public[*].id &&
      output.private_subnet_ids == aws_subnet.private[*].id
    )
    error_message = "[R9] The public and private subnet IDs must be output."
  }

  assert {
    condition     = output.app_security_group_id == aws_security_group.app.id
    error_message = "[R9] The app security group ID must be output."
  }

  assert {
    condition = (
      output.db_endpoint == aws_db_instance.db.address &&
      output.db_port == 5432 &&
      aws_db_instance.db.port == 5432 &&
      output.db_name == "peekaboo"
    )
    error_message = "[R9] The database endpoint, port 5432 and name must be output."
  }

  assert {
    condition     = output.db_master_user_secret_arn == "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock"
    error_message = "[R9] The ARN of the master password secret must be output."
  }
}
