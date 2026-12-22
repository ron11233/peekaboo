# The scheduler, the three workers and the Alert sender of ticket #33: queues, services, roles and
# the worker network, checked against a mock AWS provider. Nothing is created and no AWS credentials
# are needed. The variables without a default come from tests/terraform.tfvars and
# tests/services.auto.tfvars (ses_from_address = "Peekaboo <alerts@example.test>").

mock_provider "aws" {
  mock_resource "aws_appautoscaling_policy" { defaults = { arn = "arn:aws:autoscaling:eu-north-1:000000000000:scalingPolicy:mock:resource/ecs/service/peekaboo/mock:policyName/mock" } }
  mock_resource "aws_iam_role" { defaults = { arn = "arn:aws:iam::000000000000:role/mock" } }
  mock_resource "aws_service_discovery_service" { defaults = { arn = "arn:aws:servicediscovery:eu-north-1:000000000000:service/srv-mock" } }
  mock_data "aws_caller_identity" { defaults = { account_id = "000000000000" } }
}

override_data {
  target = data.aws_availability_zones.available
  values = {
    names = ["eu-north-1a", "eu-north-1b", "eu-north-1c"]
  }
}

override_resource {
  target = aws_db_instance.db
  values = {
    address = "peekaboo.mock.eu-north-1.rds.amazonaws.com"
    master_user_secret = [{
      kms_key_id    = "alias/aws/secretsmanager"
      secret_arn    = "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock"
      secret_status = "active"
    }]
  }
}

# Each role with the ARN that AWS would give it.
override_resource {
  target = aws_iam_role.execution
  values = { arn = "arn:aws:iam::000000000000:role/peekaboo-ecs-execution" }
}

override_resource {
  target = aws_iam_role.services_execution
  values = { arn = "arn:aws:iam::000000000000:role/peekaboo-services-execution" }
}

override_resource {
  target = aws_iam_role.service["scheduler"]
  values = { arn = "arn:aws:iam::000000000000:role/peekaboo-scheduler-task" }
}

override_resource {
  target = aws_iam_role.service["plain-check-worker"]
  values = { arn = "arn:aws:iam::000000000000:role/peekaboo-plain-check-worker-task" }
}

override_resource {
  target = aws_iam_role.service["browser-check-worker"]
  values = { arn = "arn:aws:iam::000000000000:role/peekaboo-browser-check-worker-task" }
}

override_resource {
  target = aws_iam_role.service["first-check-worker"]
  values = { arn = "arn:aws:iam::000000000000:role/peekaboo-first-check-worker-task" }
}

override_resource {
  target = aws_iam_role.service["alert-sender"]
  values = { arn = "arn:aws:iam::000000000000:role/peekaboo-alert-sender-task" }
}

run "r1_check_queues_and_dead_letter_queues" {
  command = apply

  # The same settings as localstack/init/ready.d/plain-check-queue.sh and browser-check-queue.sh.
  assert {
    condition = alltrue([
      for pair in [
        [aws_sqs_queue.plain_check, aws_sqs_queue.plain_check_dead, "peekaboo-plain-check"],
        [aws_sqs_queue.browser_check, aws_sqs_queue.browser_check_dead, "peekaboo-browser-check"],
        ] : (
        pair[0].name == pair[2] &&
        pair[1].name == "${pair[2]}-dead" &&
        pair[0].visibility_timeout_seconds == 120 &&
        jsondecode(pair[0].redrive_policy).deadLetterTargetArn == pair[1].arn &&
        tonumber(jsondecode(pair[0].redrive_policy).maxReceiveCount) == 4 &&
        pair[1].message_retention_seconds == 1209600
      )
    ])
    error_message = "[R1] The plain-check and browser-check queues must hide a taken job 2 minutes and move it after 4 deliveries to its own dead-letter queue, which keeps it 14 days."
  }

  assert {
    condition     = aws_sqs_queue.plain_check_dead.arn != aws_sqs_queue.browser_check_dead.arn
    error_message = "[R1] Each queue must have its own dead-letter queue."
  }
}

run "r2_five_services_with_their_image_command_and_size" {
  command = apply

  assert {
    condition = (
      { for k, t in aws_ecs_task_definition.service : k => {
        family  = t.family
        cpu     = tonumber(t.cpu)
        memory  = tonumber(t.memory)
        name    = jsondecode(t.container_definitions)[0].name
        image   = jsondecode(t.container_definitions)[0].image
        command = jsondecode(t.container_definitions)[0].command
      } } ==
      {
        scheduler = {
          family  = "peekaboo-scheduler", cpu = 256, memory = 512, name = "scheduler",
          image   = "${aws_ecr_repository.api.repository_url}:0123456789abcdef0123456789abcdef01234567"
          command = ["node", "dist/scheduler.js"]
        }
        plain-check-worker = {
          family  = "peekaboo-plain-check-worker", cpu = 256, memory = 512, name = "plain-check-worker",
          image   = "${aws_ecr_repository.api.repository_url}:0123456789abcdef0123456789abcdef01234567"
          command = ["node", "dist/check-worker.js"]
        }
        alert-sender = {
          family  = "peekaboo-alert-sender", cpu = 256, memory = 512, name = "alert-sender",
          image   = "${aws_ecr_repository.api.repository_url}:0123456789abcdef0123456789abcdef01234567"
          command = ["node", "dist/alert-sender.js"]
        }
        first-check-worker = {
          family  = "peekaboo-first-check-worker", cpu = 512, memory = 1024, name = "first-check-worker",
          image   = "${aws_ecr_repository.worker.repository_url}:0123456789abcdef0123456789abcdef01234567"
          command = ["node", "dist/worker.js"]
        }
        browser-check-worker = {
          family  = "peekaboo-browser-check-worker", cpu = 512, memory = 1024, name = "browser-check-worker",
          image   = "${aws_ecr_repository.worker.repository_url}:0123456789abcdef0123456789abcdef01234567"
          command = ["node", "dist/browser-check-worker.js"]
        }
      }
    )
    error_message = "[R2] There must be exactly the five task definitions, each with its image at the given tag, command and size."
  }

  assert {
    condition     = aws_ecr_repository.worker.name == "peekaboo-worker" && aws_ecr_repository.api.name == "peekaboo-api"
    error_message = "[R2] The worker image must have its own repository, peekaboo-worker."
  }

  assert {
    condition = alltrue([
      for t in aws_ecs_task_definition.service : (
        t.runtime_platform[0].cpu_architecture == "ARM64" &&
        t.runtime_platform[0].operating_system_family == "LINUX" &&
        t.network_mode == "awsvpc" &&
        toset(t.requires_compatibilities) == toset(["FARGATE"]) &&
        length(jsondecode(t.container_definitions)) == 1 &&
        try(length(jsondecode(t.container_definitions)[0].portMappings), 0) == 0
      )
    ])
    error_message = "[R2] Each service must be one ARM64 Linux Fargate container with no port."
  }

  assert {
    condition = alltrue([
      for k, t in aws_ecs_task_definition.service : (
        jsondecode(t.container_definitions)[0].logConfiguration.logDriver == "awslogs" &&
        jsondecode(t.container_definitions)[0].logConfiguration.options["awslogs-group"] == "/ecs/peekaboo-${k}" &&
        jsondecode(t.container_definitions)[0].logConfiguration.options["awslogs-group"] == aws_cloudwatch_log_group.service[k].name &&
        jsondecode(t.container_definitions)[0].logConfiguration.options["awslogs-region"] == "eu-north-1"
      )
    ])
    error_message = "[R2] Each service must log to its own Terraform-managed log group, /ecs/peekaboo-<service>."
  }

  assert {
    condition = (
      keys(aws_ecs_service.service) == keys(aws_ecs_task_definition.service) &&
      alltrue([
        for k, s in aws_ecs_service.service : (
          s.name == "peekaboo-${k}" &&
          s.cluster == aws_ecs_cluster.main.id &&
          s.task_definition == aws_ecs_task_definition.service[k].arn &&
          s.launch_type == "FARGATE"
        )
      ])
    )
    error_message = "[R2] Each of the five must be its own ECS service on Fargate in the cluster, running its own task definition."
  }

  assert {
    condition = alltrue([
      for k, t in aws_ecs_task_definition.service : (
        t.execution_role_arn == aws_iam_role.services_execution.arn &&
        t.task_role_arn == aws_iam_role.service[k].arn
      )
    ])
    error_message = "[R8][R9] Each service must use the shared execution role and its own task role."
  }
}

run "r3_desired_count_defaults_to_zero" {
  command = apply

  assert {
    condition = length(aws_ecs_service.service) == 5 && alltrue([
      for s in aws_ecs_service.service : s.desired_count == 0 && s.wait_for_steady_state == true
    ])
    error_message = "[R3] Without services_desired_count no service may run a task, and apply must wait for each service."
  }
}

run "r3_desired_count_one" {
  command = apply

  variables {
    services_desired_count = 1
  }

  assert {
    condition = length(aws_ecs_service.service) == 5 && alltrue([
      for s in aws_ecs_service.service : s.desired_count == 1
    ])
    error_message = "[R3] services_desired_count = 1 must run one task of every service."
  }

  # The API keeps its own count.
  assert {
    condition     = aws_ecs_service.api.desired_count == 0
    error_message = "[R3] services_desired_count must not change the API's count."
  }
}

run "r4_settings_of_each_service" {
  command = apply

  assert {
    condition = (
      { for k, t in aws_ecs_task_definition.service : k => { for e in jsondecode(t.container_definitions)[0].environment : e.name => e.value } } ==
      {
        scheduler = {
          NODE_ENV                = "production"
          DATABASE_SSL            = "verify"
          DATABASE_HOST           = "peekaboo.mock.eu-north-1.rds.amazonaws.com"
          DATABASE_PORT           = "5432"
          DATABASE_NAME           = "peekaboo"
          AWS_REGION              = "eu-north-1"
          FIRST_CHECK_QUEUE_URL   = aws_sqs_queue.first_check.url
          PLAIN_CHECK_QUEUE_URL   = aws_sqs_queue.plain_check.url
          BROWSER_CHECK_QUEUE_URL = aws_sqs_queue.browser_check.url
        }
        plain-check-worker = {
          NODE_ENV              = "production"
          DATABASE_SSL          = "verify"
          DATABASE_HOST         = "peekaboo.mock.eu-north-1.rds.amazonaws.com"
          DATABASE_PORT         = "5432"
          DATABASE_NAME         = "peekaboo"
          AWS_REGION            = "eu-north-1"
          PLAIN_CHECK_QUEUE_URL = aws_sqs_queue.plain_check.url
        }
        browser-check-worker = {
          NODE_ENV                = "production"
          DATABASE_SSL            = "verify"
          DATABASE_HOST           = "peekaboo.mock.eu-north-1.rds.amazonaws.com"
          DATABASE_PORT           = "5432"
          DATABASE_NAME           = "peekaboo"
          AWS_REGION              = "eu-north-1"
          BROWSER_CHECK_QUEUE_URL = aws_sqs_queue.browser_check.url
        }
        first-check-worker = {
          NODE_ENV              = "production"
          DATABASE_SSL          = "verify"
          DATABASE_HOST         = "peekaboo.mock.eu-north-1.rds.amazonaws.com"
          DATABASE_PORT         = "5432"
          DATABASE_NAME         = "peekaboo"
          AWS_REGION            = "eu-north-1"
          FIRST_CHECK_QUEUE_URL = aws_sqs_queue.first_check.url
        }
        alert-sender = {
          NODE_ENV             = "production"
          DATABASE_SSL         = "verify"
          DATABASE_HOST        = "peekaboo.mock.eu-north-1.rds.amazonaws.com"
          DATABASE_PORT        = "5432"
          DATABASE_NAME        = "peekaboo"
          AWS_REGION           = "eu-north-1"
          EMAIL_SENDER         = "ses"
          SES_FROM_ADDRESS     = "Peekaboo <alerts@example.test>"
          ALERT_SENDING_PAUSED = "false"
        }
      }
    )
    error_message = "[R4] Each service must have exactly its listed settings: the database's over verified SSL, the region, and only the queues it uses."
  }

  assert {
    condition = alltrue([
      for t in aws_ecs_task_definition.service :
      { for s in jsondecode(t.container_definitions)[0].secrets : s.name => s.valueFrom } ==
      {
        DATABASE_USER     = "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock:username::"
        DATABASE_PASSWORD = "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock:password::"
      }
    ])
    error_message = "[R4] Each service must take only the database user and password, from the RDS secret."
  }

  assert {
    condition = length(setintersection(
      toset(flatten([
        for t in aws_ecs_task_definition.service : concat(
          [for e in jsondecode(t.container_definitions)[0].environment : e.name],
          [for s in jsondecode(t.container_definitions)[0].secrets : s.name],
        )
      ])),
      toset([
        "TEST_MODE", "ALLOWED_INTERNAL_HOSTS", "FAKE_INBOX_URL", "SQS_ENDPOINT", "SES_ENDPOINT",
        "SCHEDULER_SPREAD_DELAYS", "AUTH_TOKEN_SECRET",
      ])
    )) == 0
    error_message = "[R4] No service may set TEST_MODE, ALLOWED_INTERNAL_HOSTS, FAKE_INBOX_URL, SQS_ENDPOINT, SES_ENDPOINT, SCHEDULER_SPREAD_DELAYS or AUTH_TOKEN_SECRET."
  }

  # Paired: the settings are visible here.
  assert {
    condition = length(aws_ecs_task_definition.service) == 5 && alltrue([
      for t in aws_ecs_task_definition.service :
      contains([for e in jsondecode(t.container_definitions)[0].environment : "${e.name}=${e.value}"], "NODE_ENV=production")
    ])
    error_message = "[R4] Every service must set NODE_ENV=production."
  }
}

run "r4_sending_paused" {
  command = apply

  variables {
    alert_sending_paused = true
  }

  assert {
    condition = contains(
      [for e in jsondecode(aws_ecs_task_definition.service["alert-sender"].container_definitions)[0].environment : "${e.name}=${e.value}"],
      "ALERT_SENDING_PAUSED=true"
    )
    error_message = "[R4] alert_sending_paused = true must hold the Alerts back."
  }
}

run "r11_ses_from_address_must_be_an_address" {
  command = plan

  variables {
    ses_from_address = "alerts at example.test"
  }

  expect_failures = [var.ses_from_address]
}

run "r11_ses_from_address_must_not_be_empty" {
  command = plan

  variables {
    ses_from_address = ""
  }

  expect_failures = [var.ses_from_address]
}

run "r5_services_network" {
  command = apply

  assert {
    condition = alltrue([
      for s in aws_ecs_service.service : (
        toset(s.network_configuration[0].subnets) == toset(aws_subnet.public[*].id) &&
        s.network_configuration[0].assign_public_ip == true &&
        length(s.service_registries) == 0 &&
        length(s.load_balancer) == 0
      )
    ])
    error_message = "[R5] Each service must run in the public subnets with a public IP, with no load balancer or Cloud Map entry."
  }

  assert {
    condition = alltrue([
      for k in ["first-check-worker", "plain-check-worker", "browser-check-worker"] :
      toset(aws_ecs_service.service[k].network_configuration[0].security_groups) == toset([aws_security_group.worker.id])
    ])
    error_message = "[R5] The three workers must be in the worker security group only."
  }

  assert {
    condition = alltrue([
      for k in ["scheduler", "alert-sender"] :
      toset(aws_ecs_service.service[k].network_configuration[0].security_groups) == toset([aws_security_group.app.id])
    ])
    error_message = "[R5] The scheduler and the Alert sender must be in the app security group."
  }

  assert {
    condition     = aws_security_group.worker.id != aws_security_group.app.id && aws_security_group.worker.vpc_id == aws_vpc.main.id
    error_message = "[R5] The worker security group must be its own group, in the VPC."
  }
}

run "r6_worker_group_reaches_only_outside_10_0_0_0_8_and_the_database" {
  command = apply

  assert {
    condition = (
      length(aws_security_group.worker.ingress) == 0 &&
      length(aws_security_group.worker.egress) == 0
    )
    error_message = "[R6] The worker security group must have no inline rules, and so no inbound rule."
  }

  assert {
    condition = (
      toset([for r in aws_vpc_security_group_egress_rule.worker_out : r.cidr_ipv4]) == toset([
        "0.0.0.0/5", "8.0.0.0/7", "11.0.0.0/8", "12.0.0.0/6", "16.0.0.0/4", "32.0.0.0/3", "64.0.0.0/2", "128.0.0.0/1",
      ]) &&
      length(aws_vpc_security_group_egress_rule.worker_out) == 8 &&
      alltrue([
        for r in aws_vpc_security_group_egress_rule.worker_out :
        r.security_group_id == aws_security_group.worker.id && r.ip_protocol == "-1" &&
        r.cidr_ipv6 == null && r.prefix_list_id == null && r.referenced_security_group_id == null
      ])
    )
    error_message = "[R6] The worker group must let out exactly the 8 blocks outside 10.0.0.0/8."
  }

  assert {
    condition = alltrue([
      for r in aws_vpc_security_group_egress_rule.worker_out : !startswith(r.cidr_ipv4, "10.")
    ])
    error_message = "[R6] The worker group must not let out to any 10.x range."
  }

  assert {
    condition = (
      aws_vpc_security_group_egress_rule.worker_to_db.security_group_id == aws_security_group.worker.id &&
      aws_vpc_security_group_egress_rule.worker_to_db.referenced_security_group_id == aws_security_group.db.id &&
      aws_vpc_security_group_egress_rule.worker_to_db.ip_protocol == "tcp" &&
      aws_vpc_security_group_egress_rule.worker_to_db.from_port == 5432 &&
      aws_vpc_security_group_egress_rule.worker_to_db.to_port == 5432 &&
      aws_vpc_security_group_egress_rule.worker_to_db.cidr_ipv4 == null
    )
    error_message = "[R6] The worker group must let out TCP 5432 to the database group only."
  }

  # The app group keeps its own rules.
  assert {
    condition     = aws_vpc_security_group_egress_rule.app_out.security_group_id == aws_security_group.app.id
    error_message = "[R6] The app group must keep its own outbound rule."
  }
}

run "r8_task_roles_allow_only_what_each_service_needs" {
  command = apply

  assert {
    condition = (
      { for k, p in aws_iam_role_policy.service : k => [
        for s in jsondecode(p.policy).Statement : {
          effect   = s.Effect
          actions  = toset(flatten([s.Action]))
          resource = toset(flatten([s.Resource]))
        }
      ] } ==
      {
        scheduler = [{
          effect   = "Allow"
          actions  = toset(["sqs:SendMessage"])
          resource = toset([aws_sqs_queue.first_check.arn, aws_sqs_queue.plain_check.arn, aws_sqs_queue.browser_check.arn])
        }]
        plain-check-worker = [{
          effect   = "Allow"
          actions  = toset(["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:SendMessage"])
          resource = toset([aws_sqs_queue.plain_check.arn])
        }]
        browser-check-worker = [{
          effect   = "Allow"
          actions  = toset(["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:SendMessage"])
          resource = toset([aws_sqs_queue.browser_check.arn])
        }]
        first-check-worker = [{
          effect   = "Allow"
          actions  = toset(["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility"])
          resource = toset([aws_sqs_queue.first_check.arn])
        }]
        alert-sender = [{
          effect   = "Allow"
          actions  = toset(["ses:SendEmail"])
          resource = toset(["arn:aws:ses:eu-north-1:000000000000:identity/example.test", "arn:aws:ses:eu-north-1:000000000000:identity/alerts@example.test"])
        }]
      }
    )
    error_message = "[R8] Each task role may do only what its service needs, on its own queue or the SES From address and its domain only."
  }

  assert {
    condition = alltrue([
      for k, p in aws_iam_role_policy.service : p.role == aws_iam_role.service[k].id
    ])
    error_message = "[R8] Each policy must belong to its own service's task role."
  }

  assert {
    condition = alltrue([
      for r in concat(values(aws_iam_role.service), [aws_iam_role.services_execution]) :
      jsondecode(r.assume_role_policy).Statement[0].Principal.Service == "ecs-tasks.amazonaws.com" &&
      length(jsondecode(r.assume_role_policy).Statement) == 1
    ])
    error_message = "[R8][R9] Only ECS tasks may take the roles."
  }

  assert {
    condition = length(distinct(concat(
      [for r in aws_iam_role.service : r.name],
      [aws_iam_role.services_execution.name, aws_iam_role.execution.name, aws_iam_role.task.name],
    ))) == 8
    error_message = "[R8][R9] The services' roles must be new roles, not the API's."
  }
}

run "r9_execution_role_allows_only_what_is_listed" {
  command = apply

  assert {
    condition = (
      aws_iam_role_policy.services_execution.role == aws_iam_role.services_execution.id &&
      alltrue([for s in jsondecode(aws_iam_role_policy.services_execution.policy).Statement : s.Effect == "Allow"]) &&
      toset(flatten([for s in jsondecode(aws_iam_role_policy.services_execution.policy).Statement : s.Action])) == toset([
        "ecr:GetAuthorizationToken",
        "ecr:BatchCheckLayerAvailability",
        "ecr:GetDownloadUrlForLayer",
        "ecr:BatchGetImage",
        "secretsmanager:GetSecretValue",
        "logs:CreateLogStream",
        "logs:PutLogEvents",
      ])
    )
    error_message = "[R9] The services' execution role may only pull from ECR, read a secret and write logs."
  }

  # Each action only on its own resources. GetAuthorizationToken has no resource of its own.
  assert {
    condition = alltrue(flatten([
      for s in jsondecode(aws_iam_role_policy.services_execution.policy).Statement : [
        for a in flatten([s.Action]) : (
          a == "ecr:GetAuthorizationToken" ? toset(flatten([s.Resource])) == toset(["*"]) :
          startswith(a, "ecr:") ? toset(flatten([s.Resource])) == toset([aws_ecr_repository.api.arn, aws_ecr_repository.worker.arn]) :
          startswith(a, "secretsmanager:") ? toset(flatten([s.Resource])) == toset([
            "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock",
          ]) :
          toset(flatten([s.Resource])) == toset([for g in aws_cloudwatch_log_group.service : "${g.arn}:*"])
        )
      ]
    ]))
    error_message = "[R9] The execution role may pull only the two repositories, read only the RDS secret (not the auth-token secret) and write only the five log groups."
  }

  assert {
    condition     = length(aws_cloudwatch_log_group.service) == 5 && aws_cloudwatch_log_group.service["scheduler"].arn != aws_cloudwatch_log_group.api.arn
    error_message = "[R9] The five log groups must be the services' own, not the API's."
  }
}

run "r10_down_removes_everything" {
  command = apply

  assert {
    condition     = aws_ecr_repository.worker.force_delete == true
    error_message = "[R10] down must delete the worker repository even with images in it."
  }

  assert {
    condition = (
      toset([for g in aws_cloudwatch_log_group.service : g.name]) == toset([
        "/ecs/peekaboo-scheduler",
        "/ecs/peekaboo-plain-check-worker",
        "/ecs/peekaboo-browser-check-worker",
        "/ecs/peekaboo-first-check-worker",
        "/ecs/peekaboo-alert-sender",
      ]) &&
      alltrue([for g in aws_cloudwatch_log_group.service : g.retention_in_days == 7])
    )
    error_message = "[R10] Every service's log group must be managed by Terraform and keep logs 7 days."
  }
}

run "every_service_checks_a_new_database_connection" {
  command = apply

  assert {
    condition = length(aws_ecs_task_definition.service) == 5 && alltrue([
      for t in aws_ecs_task_definition.service :
      jsondecode(t.container_definitions)[0].healthCheck.command == ["CMD", "node", "dist/database-check.js"]
    ])
    error_message = "Every service must have the health check dist/database-check.js, so that a task with an old database password is replaced."
  }
}
