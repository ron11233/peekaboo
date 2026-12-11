# The API on ECS Fargate, reachable over HTTPS through an API Gateway HTTP API, a VPC link and Cloud
# Map, and the one-off migrate task that infra/env.sh runs before the API starts.
#
#   HTTP API -> VPC link -> Cloud Map (SRV) -> API task (public subnet, port 3000 only from the link)

variable "google_client_id" {
  description = "The Google OAuth client ID of the extension. Set it in infra/env.auto.tfvars."
  type        = string

  validation {
    condition     = trimspace(var.google_client_id) != ""
    error_message = "Set google_client_id in infra/env.auto.tfvars."
  }
}

variable "api_image_tag" {
  description = "The tag of the API image in ECR: the git commit. infra/env.sh sets it."
  type        = string
}

variable "api_desired_count" {
  description = "How many API tasks run. infra/env.sh sets 0 until the migrations have run, then 1."
  type        = number
  default     = 0
}

locals {
  region    = "eu-north-1"
  api_image = "${aws_ecr_repository.api.repository_url}:${var.api_image_tag}"
  # The secret that RDS manages. join() rather than one(), so that the mock tests that leave it out
  # still plan.
  db_secret  = join("", aws_db_instance.db.master_user_secret[*].secret_arn)
  api_health = "fetch('http://127.0.0.1:3000/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

  # What both the API and the migrate task need to reach the database, over verified SSL.
  db_environment = [
    { name = "NODE_ENV", value = "production" },
    { name = "DATABASE_SSL", value = "verify" },
    { name = "DATABASE_HOST", value = aws_db_instance.db.address },
    { name = "DATABASE_PORT", value = tostring(aws_db_instance.db.port) },
    { name = "DATABASE_NAME", value = aws_db_instance.db.db_name },
  ]
  db_secrets = [
    { name = "DATABASE_USER", valueFrom = "${local.db_secret}:username::" },
    { name = "DATABASE_PASSWORD", valueFrom = "${local.db_secret}:password::" },
  ]

  logs = {
    logDriver = "awslogs"
    options = {
      awslogs-group         = aws_cloudwatch_log_group.api.name
      awslogs-region        = local.region
      awslogs-stream-prefix = "ecs"
    }
  }
}

resource "aws_cloudwatch_log_group" "api" {
  name              = "/ecs/peekaboo-api"
  retention_in_days = 7
}

resource "aws_ecs_cluster" "main" {
  name = "peekaboo"
}

# Roles

locals {
  ecs_tasks_may_assume = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
    }]
  })
}

# Used by ECS to start a task: pull the image, read the secrets, write the logs.
resource "aws_iam_role" "execution" {
  name               = "peekaboo-ecs-execution"
  assume_role_policy = local.ecs_tasks_may_assume
}

resource "aws_iam_role_policy" "execution" {
  name = "start-tasks"
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = ["*"] },
      {
        Effect   = "Allow"
        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"]
        Resource = [aws_ecr_repository.api.arn]
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [aws_secretsmanager_secret.auth_token.arn, local.db_secret]
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = ["${aws_cloudwatch_log_group.api.arn}:*"]
      },
    ]
  })
}

# Used by the API itself.
resource "aws_iam_role" "task" {
  name               = "peekaboo-api-task"
  assume_role_policy = local.ecs_tasks_may_assume
}

resource "aws_iam_role_policy" "task" {
  name = "send-first-checks"
  role = aws_iam_role.task.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["sqs:SendMessage"], Resource = [aws_sqs_queue.first_check.arn] }]
  })
}

# Task definitions

resource "aws_ecs_task_definition" "api" {
  family                   = "peekaboo-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }

  container_definitions = jsonencode([{
    name         = "api"
    image        = local.api_image
    essential    = true
    portMappings = [{ containerPort = 3000, protocol = "tcp" }]
    environment = concat(local.db_environment, [
      { name = "GOOGLE_CLIENT_ID", value = var.google_client_id },
      { name = "FIRST_CHECK_QUEUE_URL", value = aws_sqs_queue.first_check.url },
      { name = "AWS_REGION", value = local.region },
    ])
    secrets = concat(local.db_secrets, [
      { name = "AUTH_TOKEN_SECRET", valueFrom = aws_secretsmanager_secret.auth_token.arn },
    ])
    # A failing check replaces the task. That also picks up a new database password after RDS
    # changes it, since the task reads the secret only when it starts.
    healthCheck = {
      command     = ["CMD", "node", "-e", local.api_health]
      interval    = 30
      timeout     = 5
      retries     = 3
      startPeriod = 60
    }
    logConfiguration = local.logs
  }])
}

resource "aws_ecs_task_definition" "migrate" {
  family                   = "peekaboo-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.execution.arn

  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }

  container_definitions = jsonencode([{
    name             = "migrate"
    image            = local.api_image
    essential        = true
    command          = ["npm", "run", "migration:run"]
    environment      = local.db_environment
    secrets          = local.db_secrets
    logConfiguration = local.logs
  }])
}

# Network: the API task is in the app security group, which the database accepts, and takes port
# 3000 only from the VPC link. It needs a way out for ECR, Secrets Manager, SQS and Google, and has
# a public IP because there is no NAT gateway.

resource "aws_security_group" "api_link" {
  name        = "peekaboo-api-link"
  description = "Peekaboo API Gateway VPC link"
  vpc_id      = aws_vpc.main.id

  tags = { Name = "peekaboo-api-link" }
}

resource "aws_vpc_security_group_egress_rule" "link_to_api" {
  security_group_id            = aws_security_group.api_link.id
  description                  = "To the API"
  ip_protocol                  = "tcp"
  from_port                    = 3000
  to_port                      = 3000
  referenced_security_group_id = aws_security_group.app.id
}

resource "aws_vpc_security_group_ingress_rule" "api_from_link" {
  security_group_id            = aws_security_group.app.id
  description                  = "The API, from the VPC link only"
  ip_protocol                  = "tcp"
  from_port                    = 3000
  to_port                      = 3000
  referenced_security_group_id = aws_security_group.api_link.id
}

resource "aws_vpc_security_group_egress_rule" "app_out" {
  security_group_id = aws_security_group.app.id
  description       = "AWS services, the database and Google"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# Service

resource "aws_service_discovery_private_dns_namespace" "main" {
  name = "peekaboo.internal"
  vpc  = aws_vpc.main.id
}

resource "aws_service_discovery_service" "api" {
  name = "api"

  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.main.id
    routing_policy = "MULTIVALUE"

    # SRV, so that API Gateway learns the port as well as the address.
    dns_records {
      type = "SRV"
      ttl  = 10
    }
  }
}

resource "aws_ecs_service" "api" {
  name            = "peekaboo-api"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.api.arn
  launch_type     = "FARGATE"
  desired_count   = var.api_desired_count
  # apply waits until the task is running and healthy.
  wait_for_steady_state = true

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.app.id]
    assign_public_ip = true
  }

  service_registries {
    registry_arn   = aws_service_discovery_service.api.arn
    container_name = "api"
    container_port = 3000
  }
}

# HTTPS entry point

resource "aws_apigatewayv2_vpc_link" "api" {
  name               = "peekaboo-api"
  subnet_ids         = aws_subnet.public[*].id
  security_group_ids = [aws_security_group.api_link.id]
}

resource "aws_apigatewayv2_api" "api" {
  name          = "peekaboo-api"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_integration" "api" {
  api_id             = aws_apigatewayv2_api.api.id
  integration_type   = "HTTP_PROXY"
  integration_method = "ANY"
  connection_type    = "VPC_LINK"
  connection_id      = aws_apigatewayv2_vpc_link.api.id
  integration_uri    = aws_service_discovery_service.api.arn
}

resource "aws_apigatewayv2_route" "api" {
  api_id    = aws_apigatewayv2_api.api.id
  route_key = "$default"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_stage" "api" {
  api_id      = aws_apigatewayv2_api.api.id
  name        = "$default"
  auto_deploy = true
}
