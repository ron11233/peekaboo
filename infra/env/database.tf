# PostgreSQL 18 on RDS, in the private subnets. `down` deletes it and its data for good.

resource "aws_db_subnet_group" "db" {
  name       = "peekaboo"
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_db_parameter_group" "db" {
  name   = "peekaboo-postgres18"
  family = "postgres18"

  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
}

resource "aws_db_instance" "db" {
  identifier     = "peekaboo"
  engine         = "postgres"
  engine_version = "18"
  instance_class = "db.t4g.micro"

  allocated_storage = 20
  storage_type      = "gp3"
  storage_encrypted = true
  multi_az          = false

  db_name                     = "peekaboo"
  username                    = "peekaboo"
  port                        = 5432
  manage_master_user_password = true

  db_subnet_group_name   = aws_db_subnet_group.db.name
  vpc_security_group_ids = [aws_security_group.db.id]
  parameter_group_name   = aws_db_parameter_group.db.name
  publicly_accessible    = false

  backup_retention_period = 1
  skip_final_snapshot     = true
  deletion_protection     = false
  apply_immediately       = true
}
