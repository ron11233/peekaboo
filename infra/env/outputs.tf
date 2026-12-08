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

# For infra/env.sh up (#32).

output "api_url" {
  description = "The HTTPS address of the API"
  value       = aws_apigatewayv2_api.api.api_endpoint
}

output "ecr_repository_url" {
  value = aws_ecr_repository.api.repository_url
}

output "ecs_cluster_name" {
  value = aws_ecs_cluster.main.name
}

output "migrate_task_definition" {
  description = "The family of the migrate task, which env.sh runs"
  value       = aws_ecs_task_definition.migrate.family
}

output "migrate_subnet_ids" {
  description = "The subnets of the migrate task, separated by commas"
  value       = join(",", aws_subnet.public[*].id)
}

output "migrate_security_group_id" {
  value = aws_security_group.app.id
}

output "log_group_name" {
  description = "The log group of the API and migrate tasks"
  value       = aws_cloudwatch_log_group.api.name
}

# For infra/load-test.sh (#37). The load-test outputs are null while load_test is false.

output "api_image_tag" {
  description = "The image tag that runs: the git commit of the last up"
  value       = var.api_image_tag
}

output "load_test_seed_task_definition" {
  value = try(aws_ecs_task_definition.load_test["seed"].family, null)
}

output "load_test_report_task_definition" {
  value = try(aws_ecs_task_definition.load_test["report"].family, null)
}

output "load_test_log_group_name" {
  value = one(aws_cloudwatch_log_group.load_test[*].name)
}
