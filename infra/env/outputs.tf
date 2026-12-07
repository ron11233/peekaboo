# For the API and workers of #32 and #33. The password stays in Secrets Manager.

output "vpc_id" {
  value = aws_vpc.main.id
}

output "public_subnet_ids" {
  value = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  value = aws_subnet.private[*].id
}

output "app_security_group_id" {
  value = aws_security_group.app.id
}

output "db_endpoint" {
  description = "The database host name"
  value       = aws_db_instance.db.address
}

output "db_port" {
  value = aws_db_instance.db.port
}

output "db_name" {
  value = aws_db_instance.db.db_name
}

output "db_master_user_secret_arn" {
  description = "The Secrets Manager secret that holds the master user name and password"
  value       = one(aws_db_instance.db.master_user_secret[*].secret_arn)
}
