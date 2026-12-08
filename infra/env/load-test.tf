# The load test on AWS (ticket #37), only while load_test is true. infra/load-test.sh turns it on and
# off. Nothing here changes the environment's own services, settings or security groups: the shop is
# reached over the internet, through its public IP, like any website.
#
#   load shop (public task, port 8080 open to all) ◄─ shop-NNN.<ip-with-dashes>.sslip.io ─ workers
#   seed and report: one-off tasks of the API image, in the app security group (run by the script)

variable "load_test" {
  description = "true adds the load shop and the seed and report tasks of the load test. infra/load-test.sh sets it."
  type        = bool
  default     = false
}

variable "load_shop_change_percent" {
  description = "The share of the load shop's items that change every 15 minutes, from 0 to 100 (CHANGE_PERCENT)."
  type        = number
  default     = 1

  validation {
    condition     = var.load_shop_change_percent >= 0 && var.load_shop_change_percent <= 100
    error_message = "load_shop_change_percent must be from 0 to 100."
  }
}

locals {
  load_test = var.load_test ? 1 : 0

  # The seed and the report. infra/load-test.sh gives the seed LOAD_SHOP_DOMAIN and the report
  # --judge-from when it runs them. Alerts go to the SES mailbox simulator, which accepts them.
  load_test_tasks = var.load_test ? {
    seed = {
      command = ["node", "dist/load-test-seed.js"]
      environment = [
        { name = "LOAD_TEST_SEED", value = "yes" },
        { name = "LOAD_TEST_EMAIL", value = "success+{n}@simulator.amazonses.com" },
      ]
    }
    report = {
      command     = ["node", "dist/load-test-report.js"]
      environment = []
    }
  } : {}

  load_test_logs = {
    logDriver = "awslogs"
    options = {
      awslogs-group         = join("", aws_cloudwatch_log_group.load_test[*].name)
      awslogs-region        = local.region
      awslogs-stream-prefix = "ecs"
    }
  }
}

resource "aws_cloudwatch_log_group" "load_test" {
  count = local.load_test

  name              = "/ecs/peekaboo-load-test"
  retention_in_days = 7
}

# Pull the API image, read the database secret, write the load test's logs. The shop's public image
# needs no permission.
resource "aws_iam_role" "load_test_execution" {
  count = local.load_test

  name               = "peekaboo-load-test-execution"
  assume_role_policy = local.ecs_tasks_may_assume
}

resource "aws_iam_role_policy" "load_test_execution" {
  count = local.load_test

  name = "start-tasks"
  role = aws_iam_role.load_test_execution[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = ["*"] },
      {
        Effect   = "Allow"
        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"]
        Resource = [aws_ecr_repository.api.arn]
      },
      { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [local.db_secret] },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = ["${aws_cloudwatch_log_group.load_test[0].arn}:*"]
      },
    ]
  })
}

resource "aws_ecs_task_definition" "load_test" {
  for_each = local.load_test_tasks

  family                   = "peekaboo-load-test-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.load_test_execution[0].arn

  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }

  container_definitions = jsonencode([{
    name             = "load-test-${each.key}"
    image            = local.api_image
    essential        = true
    command          = each.value.command
    environment      = concat(local.db_environment, each.value.environment)
    secrets          = local.db_secrets
    logConfiguration = local.load_test_logs
  }])
}

# The load shop: load-test/shop/server.mjs, which needs nothing but Node, passed to the public Node
# image, so that it needs no image of its own.
resource "aws_ecs_task_definition" "load_shop" {
  count = local.load_test

  family                   = "peekaboo-load-shop"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.load_test_execution[0].arn

  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }

  container_definitions = jsonencode([{
    name         = "load-shop"
    image        = "public.ecr.aws/docker/library/node:24-alpine"
    essential    = true
    command      = ["node", "--input-type=module", "--eval", file("${path.module}/../../load-test/shop/server.mjs")]
    portMappings = [{ containerPort = 8080, protocol = "tcp" }]
    environment  = [{ name = "CHANGE_PERCENT", value = tostring(var.load_shop_change_percent) }]
    # Passes on the stop signal, which Node ignores as process 1.
    linuxParameters  = { initProcessEnabled = true }
    logConfiguration = local.load_test_logs
  }])
}

# Its own group: port 8080 from anywhere, since the workers reach it through its public IP.
resource "aws_security_group" "load_shop" {
  count = local.load_test

  name        = "peekaboo-load-shop"
  description = "Peekaboo load shop of the load test, public on port 8080"
  vpc_id      = aws_vpc.main.id

  tags = { Name = "peekaboo-load-shop" }
}

resource "aws_vpc_security_group_ingress_rule" "load_shop" {
  count = local.load_test

  security_group_id = aws_security_group.load_shop[0].id
  description       = "The load shop, from anywhere"
  ip_protocol       = "tcp"
  from_port         = 8080
  to_port           = 8080
  cidr_ipv4         = "0.0.0.0/0"
}

# To pull its image and write its logs.
resource "aws_vpc_security_group_egress_rule" "load_shop_out" {
  count = local.load_test

  security_group_id = aws_security_group.load_shop[0].id
  description       = "The image registry and the logs"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_ecs_service" "load_shop" {
  count = local.load_test

  name            = "peekaboo-load-shop"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.load_shop[0].arn
  launch_type     = "FARGATE"
  desired_count   = 1
  # apply waits until the task is running.
  wait_for_steady_state = true

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.load_shop[0].id]
    assign_public_ip = true
  }
}
