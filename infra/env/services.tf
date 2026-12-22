# The scheduler, the three workers and the Alert sender (#33): one ECS Fargate service of one task
# each, with no port, no load balancer and no Cloud Map entry. Like the API, they run in the public
# subnets with a public IP, since there is no NAT gateway.
#
#   API ─► first-check ─► first-check-worker (Chromium) ─┐
#   scheduler ─► plain-check ─► plain-check-worker ──────┼─► RDS ─► alert-sender ─► SES
#             └► browser-check ─► browser-check-worker ──┘
#
# Chromium runs without its sandbox (Playwright's default): see docs/SPEC.md, Known limitations.

variable "ses_from_address" {
  description = "The From address of Alert emails, at the domain verified in SES. Set it in infra/env.auto.tfvars."
  type        = string

  # The same rule as the Alert sender's: `alerts@domain` or `Name <alerts@domain>`.
  validation {
    condition     = can(regex("^(?:[^<>]*<[^\\s<>@]+@[^\\s<>@]+\\.[^\\s<>@]+>|[^\\s<>@]+@[^\\s<>@]+\\.[^\\s<>@]+)$", var.ses_from_address))
    error_message = "Set ses_from_address in infra/env.auto.tfvars to an address at your SES domain, such as \"alerts@example.com\" or \"Peekaboo <alerts@example.com>\"."
  }
}

variable "alert_sending_paused" {
  description = "true holds every Alert back. Change it in infra/env.auto.tfvars and run up again."
  type        = bool
  default     = false
}

variable "services_desired_count" {
  description = "How many tasks each of the five services runs. infra/env.sh sets 0 until the migrations have run, then 1. The workers then scale from there (scaling.tf)."
  type        = number
  default     = 0
}

locals {
  # "arn:aws:iam::<account>:role", taken from the API's execution role. The services' roles are named
  # with it rather than read from each role, because the mock tests of api.tftest.hcl give new roles
  # no valid ARN, which the task definitions refuse.
  role_arn     = split("/", aws_iam_role.execution.arn)[0]
  account      = split(":", local.role_arn)[4]
  worker_image = "${aws_ecr_repository.worker.repository_url}:${var.api_image_tag}"
  # The From address, and its domain. SES sends as whichever of the two is verified: the domain,
  # or the address alone (such as a Gmail address while testing, see README, "Email (SES)").
  ses_address = regex("([^\\s<>@]+@[^\\s<>@]+)>?$", var.ses_from_address)[0]
  ses_domain  = regex("@([^\\s<>@]+)>?$", var.ses_from_address)[0]

  # What a worker needs to take jobs from its queue.
  take_jobs = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility"]

  # For each service: its image, command, size, security group, its own settings besides the
  # database's, and what its task role allows.
  services = {
    # The scheduler sends executions to every queue, the first-check queue included (an execution
    # that the API could not send, or one left by the migration to the job scheduler).
    scheduler = {
      image          = local.api_image
      command        = ["node", "dist/scheduler.js"]
      cpu            = 256
      memory         = 512
      security_group = aws_security_group.app.id
      environment = [
        { name = "FIRST_CHECK_QUEUE_URL", value = aws_sqs_queue.first_check.url },
        { name = "PLAIN_CHECK_QUEUE_URL", value = aws_sqs_queue.plain_check.url },
        { name = "BROWSER_CHECK_QUEUE_URL", value = aws_sqs_queue.browser_check.url },
      ]
      actions   = ["sqs:SendMessage"]
      resources = [aws_sqs_queue.first_check.arn, aws_sqs_queue.plain_check.arn, aws_sqs_queue.browser_check.arn]
    }
    # SendMessage for the second look, which goes back to the worker's own queue.
    plain-check-worker = {
      image          = local.api_image
      command        = ["node", "dist/check-worker.js"]
      cpu            = 256
      memory         = 512
      security_group = aws_security_group.worker.id
      environment    = [{ name = "PLAIN_CHECK_QUEUE_URL", value = aws_sqs_queue.plain_check.url }]
      actions        = concat(local.take_jobs, ["sqs:SendMessage"])
      resources      = [aws_sqs_queue.plain_check.arn]
    }
    browser-check-worker = {
      image          = local.worker_image
      command        = ["node", "dist/browser-check-worker.js"]
      cpu            = 512
      memory         = 1024
      security_group = aws_security_group.worker.id
      environment    = [{ name = "BROWSER_CHECK_QUEUE_URL", value = aws_sqs_queue.browser_check.url }]
      actions        = concat(local.take_jobs, ["sqs:SendMessage"])
      resources      = [aws_sqs_queue.browser_check.arn]
    }
    first-check-worker = {
      image          = local.worker_image
      command        = ["node", "dist/worker.js"]
      cpu            = 512
      memory         = 1024
      security_group = aws_security_group.worker.id
      environment    = [{ name = "FIRST_CHECK_QUEUE_URL", value = aws_sqs_queue.first_check.url }]
      actions        = local.take_jobs
      resources      = [aws_sqs_queue.first_check.arn]
    }
    alert-sender = {
      image          = local.api_image
      command        = ["node", "dist/alert-sender.js"]
      cpu            = 256
      memory         = 512
      security_group = aws_security_group.app.id
      environment = [
        { name = "EMAIL_SENDER", value = "ses" },
        { name = "SES_FROM_ADDRESS", value = var.ses_from_address },
        { name = "ALERT_SENDING_PAUSED", value = tostring(var.alert_sending_paused) },
      ]
      actions   = ["ses:SendEmail"]
      resources = [for identity in [local.ses_domain, local.ses_address] : "arn:aws:ses:${local.region}:${local.account}:identity/${identity}"]
    }
  }
}

resource "aws_cloudwatch_log_group" "service" {
  for_each = local.services

  name              = "/ecs/peekaboo-${each.key}"
  retention_in_days = 7
}

# Shared by the five services: pull either image, read the database secret, write their logs. The
# API keeps its own (api.tf).
resource "aws_iam_role" "services_execution" {
  name               = "peekaboo-services-execution"
  assume_role_policy = local.ecs_tasks_may_assume
}

resource "aws_iam_role_policy" "services_execution" {
  name = "start-tasks"
  role = aws_iam_role.services_execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = ["*"] },
      {
        Effect   = "Allow"
        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"]
        Resource = [aws_ecr_repository.api.arn, aws_ecr_repository.worker.arn]
      },
      { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [local.db_secret] },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = [for group in aws_cloudwatch_log_group.service : "${group.arn}:*"]
      },
    ]
  })
}

# One for each service, with only what it needs.
resource "aws_iam_role" "service" {
  for_each = local.services

  name               = "peekaboo-${each.key}-task"
  assume_role_policy = local.ecs_tasks_may_assume
}

resource "aws_iam_role_policy" "service" {
  for_each = local.services

  name = "peekaboo-${each.key}"
  role = aws_iam_role.service[each.key].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = each.value.actions, Resource = each.value.resources }]
  })
}

resource "aws_ecs_task_definition" "service" {
  for_each = local.services

  family                   = "peekaboo-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = each.value.cpu
  memory                   = each.value.memory
  execution_role_arn       = "${local.role_arn}/${aws_iam_role.services_execution.name}"
  task_role_arn            = "${local.role_arn}/${aws_iam_role.service[each.key].name}"

  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }

  # The workers get Fargate's longest stop, 120 s, so a job in progress finishes when scaling in.
  container_definitions = jsonencode([merge(contains(keys(local.worker_queue), each.key) ? { stopTimeout = 120 } : {}, {
    name        = each.key
    image       = each.value.image
    essential   = true
    command     = each.value.command
    environment = concat(local.db_environment, [{ name = "AWS_REGION", value = local.region }], each.value.environment)
    secrets     = local.db_secrets
    # A new database connection, with the password the task started with. When RDS changes the
    # password (every 7 days), it fails and ECS replaces the task, which reads the new one.
    healthCheck = {
      command     = ["CMD", "node", "dist/database-check.js"]
      interval    = 60
      timeout     = 10
      retries     = 3
      startPeriod = 60
    }
    # As `init: true` in compose.yaml: something to pass on signals and reap Chromium's processes.
    linuxParameters = { initProcessEnabled = true }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.service[each.key].name
        awslogs-region        = local.region
        awslogs-stream-prefix = "ecs"
      }
    }
  })])
}

resource "aws_ecs_service" "service" {
  for_each = local.services

  name            = "peekaboo-${each.key}"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.service[each.key].arn
  launch_type     = "FARGATE"
  desired_count   = var.services_desired_count
  # apply waits until the task is running.
  wait_for_steady_state = true

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [each.value.security_group]
    assign_public_ip = true
  }
}
