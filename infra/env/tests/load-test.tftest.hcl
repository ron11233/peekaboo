# The load test on AWS of ticket #37: behind the variable load_test, a public load shop and the seed
# and report tasks of the load test. Checked against a mock AWS provider: nothing is created and no
# AWS credentials are needed. The variables without a default come from tests/terraform.tfvars,
# tests/services.auto.tfvars and tests/alarms.auto.tfvars.
#
# R1 load_test (default false) adds exactly the load shop's task definition and service, its own
#    security group with its rule, the seed and report task definitions, and their log group
# R2 the load shop: one public ARM64 Fargate task of 256 CPU and 512 MB in the public subnets, from a
#    public Node 24 image (no new repository), running load-test/shop/server.mjs on port 8080, with
#    CHANGE_PERCENT from load_shop_change_percent (default 1, from 0 to 100)
# R3 the seed and report tasks: the API image, their commands, the database settings, LOAD_TEST_SEED
#    and LOAD_TEST_EMAIL on the seed only, their own log group, and an execution role that may only
#    pull the API image, read the database secret and write that log group
# R4 only the load shop is exempt: no setting of any task changes, ALLOWED_INTERNAL_HOSTS is set
#    nowhere, the workers' security group is unchanged, and only the shop's own group opens 8080
# R7 the outputs that infra/load-test.sh reads
#
# Contracts: the service and family peekaboo-load-shop, the families peekaboo-load-test-seed and
# peekaboo-load-test-report with the containers load-test-seed and load-test-report, the log group
# /ecs/peekaboo-load-test, and the outputs api_image_tag, load_test_seed_task_definition,
# load_test_report_task_definition and load_test_log_group_name.

mock_provider "aws" {
  mock_resource "aws_appautoscaling_policy" { defaults = { arn = "arn:aws:autoscaling:eu-north-1:000000000000:scalingPolicy:mock:resource/ecs/service/peekaboo/mock:policyName/mock" } }
  mock_resource "aws_iam_role" { defaults = { arn = "arn:aws:iam::000000000000:role/mock" } }
  mock_resource "aws_service_discovery_service" { defaults = { arn = "arn:aws:servicediscovery:eu-north-1:000000000000:service/srv-mock" } }
  mock_resource "aws_sns_topic" { defaults = { arn = "arn:aws:sns:eu-north-1:000000000000:peekaboo-alarms" } }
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

override_resource {
  target = aws_iam_role.execution
  values = { arn = "arn:aws:iam::000000000000:role/peekaboo-ecs-execution" }
}

run "r1_without_load_test_there_is_no_shop_and_no_load_test_task" {
  command = apply

  assert {
    condition = (
      length(aws_ecs_service.load_shop) == 0 &&
      length(aws_ecs_task_definition.load_shop) == 0 &&
      length(aws_security_group.load_shop) == 0 &&
      length(aws_vpc_security_group_ingress_rule.load_shop) == 0 &&
      length(aws_ecs_task_definition.load_test) == 0 &&
      length(aws_cloudwatch_log_group.load_test) == 0
    )
    error_message = "[#37 R1] Without load_test there must be no load shop, no shop security group and no load-test task."
  }

  # Paired: the rest of the environment is there.
  assert {
    condition     = length(aws_ecs_service.service) == 5 && aws_ecs_service.api.name == "peekaboo-api"
    error_message = "[#37 R1] The environment's own services must be there without load_test."
  }
}

run "r1_with_load_test_there_are_the_shop_and_the_two_tasks" {
  command = apply

  variables {
    load_test = true
  }

  assert {
    condition = (
      length(aws_ecs_service.load_shop) == 1 &&
      length(aws_ecs_task_definition.load_shop) == 1 &&
      length(aws_security_group.load_shop) == 1 &&
      length(aws_vpc_security_group_ingress_rule.load_shop) == 1 &&
      length(aws_cloudwatch_log_group.load_test) == 1 &&
      toset([for t in aws_ecs_task_definition.load_test : t.family]) == toset(["peekaboo-load-test-seed", "peekaboo-load-test-report"])
    )
    error_message = "[#37 R1] load_test = true must add the load shop, its security group and rule, the seed and report task definitions and their log group."
  }

  assert {
    condition = (
      aws_cloudwatch_log_group.load_test[0].name == "/ecs/peekaboo-load-test" &&
      aws_cloudwatch_log_group.load_test[0].retention_in_days == 7
    )
    error_message = "[#37 R1][#37 R3] The load test must log to its own group, /ecs/peekaboo-load-test, kept 7 days."
  }

  # The environment itself is the same.
  assert {
    condition     = length(aws_ecs_service.service) == 5 && length(aws_ecs_task_definition.service) == 5
    error_message = "[#37 R1] load_test must not add or remove any of the five services."
  }
}

run "r2_the_load_shop_is_one_public_task_running_the_shop" {
  command = apply

  variables {
    load_test              = true
    services_desired_count = 1
    api_desired_count      = 1
  }

  assert {
    condition = (
      aws_ecs_task_definition.load_shop[0].family == "peekaboo-load-shop" &&
      tonumber(aws_ecs_task_definition.load_shop[0].cpu) == 256 &&
      tonumber(aws_ecs_task_definition.load_shop[0].memory) == 512 &&
      aws_ecs_task_definition.load_shop[0].runtime_platform[0].cpu_architecture == "ARM64" &&
      aws_ecs_task_definition.load_shop[0].runtime_platform[0].operating_system_family == "LINUX" &&
      aws_ecs_task_definition.load_shop[0].network_mode == "awsvpc" &&
      toset(aws_ecs_task_definition.load_shop[0].requires_compatibilities) == toset(["FARGATE"]) &&
      length(jsondecode(aws_ecs_task_definition.load_shop[0].container_definitions)) == 1
    )
    error_message = "[#37 R2] The load shop must be one ARM64 Linux Fargate container of 256 CPU and 512 MB, family peekaboo-load-shop."
  }

  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.load_shop[0].container_definitions)[0].image == "public.ecr.aws/docker/library/node:24-alpine" &&
      jsondecode(aws_ecs_task_definition.load_shop[0].container_definitions)[0].command == [
        "node", "--input-type=module", "--eval", file("../../load-test/shop/server.mjs"),
      ] &&
      [for p in jsondecode(aws_ecs_task_definition.load_shop[0].container_definitions)[0].portMappings : [p.containerPort, p.protocol]] == [[8080, "tcp"]]
    )
    error_message = "[#37 R2] The load shop must run load-test/shop/server.mjs in the public Node 24 image, on port 8080."
  }

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.load_shop[0].container_definitions)[0].environment : e.name => e.value } ==
      { CHANGE_PERCENT = "1" }
    )
    error_message = "[#37 R2] The load shop's only setting must be CHANGE_PERCENT, 1 by default."
  }

  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.load_shop[0].container_definitions)[0].logConfiguration.options["awslogs-group"] == aws_cloudwatch_log_group.load_test[0].name &&
      jsondecode(aws_ecs_task_definition.load_shop[0].container_definitions)[0].logConfiguration.options["awslogs-region"] == "eu-north-1"
    )
    error_message = "[#37 R2] The load shop must log to the load test's log group."
  }

  assert {
    condition = (
      aws_ecs_service.load_shop[0].name == "peekaboo-load-shop" &&
      aws_ecs_service.load_shop[0].cluster == aws_ecs_cluster.main.id &&
      aws_ecs_service.load_shop[0].task_definition == aws_ecs_task_definition.load_shop[0].arn &&
      aws_ecs_service.load_shop[0].launch_type == "FARGATE" &&
      aws_ecs_service.load_shop[0].desired_count == 1 &&
      toset(aws_ecs_service.load_shop[0].network_configuration[0].subnets) == toset(aws_subnet.public[*].id) &&
      aws_ecs_service.load_shop[0].network_configuration[0].assign_public_ip == true &&
      toset(aws_ecs_service.load_shop[0].network_configuration[0].security_groups) == toset([aws_security_group.load_shop[0].id])
    )
    error_message = "[#37 R2] The load shop must be the service peekaboo-load-shop with 1 task in the public subnets, with a public IP, in its own security group only."
  }
}

run "r2_change_percent_from_the_variable" {
  command = apply

  variables {
    load_test                = true
    load_shop_change_percent = 5
  }

  assert {
    condition = contains(
      [for e in jsondecode(aws_ecs_task_definition.load_shop[0].container_definitions)[0].environment : "${e.name}=${e.value}"],
      "CHANGE_PERCENT=5"
    )
    error_message = "[#37 R2] load_shop_change_percent = 5 must give the load shop CHANGE_PERCENT=5."
  }
}

run "r2_change_percent_above_100_is_refused" {
  command = plan

  variables {
    load_test                = true
    load_shop_change_percent = 101
  }

  expect_failures = [var.load_shop_change_percent]
}

run "r2_change_percent_below_0_is_refused" {
  command = plan

  variables {
    load_test                = true
    load_shop_change_percent = -1
  }

  expect_failures = [var.load_shop_change_percent]
}

run "r3_seed_and_report_tasks" {
  command = apply

  variables {
    load_test = true
  }

  assert {
    condition = (
      { for k, t in aws_ecs_task_definition.load_test : t.family => {
        name    = jsondecode(t.container_definitions)[0].name
        image   = jsondecode(t.container_definitions)[0].image
        command = jsondecode(t.container_definitions)[0].command
        count   = length(jsondecode(t.container_definitions))
        arch    = t.runtime_platform[0].cpu_architecture
      } } ==
      {
        peekaboo-load-test-seed = {
          name    = "load-test-seed"
          image   = "${aws_ecr_repository.api.repository_url}:0123456789abcdef0123456789abcdef01234567"
          command = ["node", "dist/load-test-seed.js"]
          count   = 1
          arch    = "ARM64"
        }
        peekaboo-load-test-report = {
          name    = "load-test-report"
          image   = "${aws_ecr_repository.api.repository_url}:0123456789abcdef0123456789abcdef01234567"
          command = ["node", "dist/load-test-report.js"]
          count   = 1
          arch    = "ARM64"
        }
      }
    )
    error_message = "[#37 R3] The seed and report tasks must run their commands in the API image at the given tag."
  }

  assert {
    condition = (
      { for k, t in aws_ecs_task_definition.load_test : jsondecode(t.container_definitions)[0].name => {
        for e in jsondecode(t.container_definitions)[0].environment : e.name => e.value
      } } ==
      {
        load-test-seed = {
          NODE_ENV        = "production"
          DATABASE_SSL    = "verify"
          DATABASE_HOST   = "peekaboo.mock.eu-north-1.rds.amazonaws.com"
          DATABASE_PORT   = "5432"
          DATABASE_NAME   = "peekaboo"
          LOAD_TEST_SEED  = "yes"
          LOAD_TEST_EMAIL = "success+{n}@simulator.amazonses.com"
        }
        load-test-report = {
          NODE_ENV      = "production"
          DATABASE_SSL  = "verify"
          DATABASE_HOST = "peekaboo.mock.eu-north-1.rds.amazonaws.com"
          DATABASE_PORT = "5432"
          DATABASE_NAME = "peekaboo"
        }
      }
    )
    error_message = "[#37 R3] The seed and report must have the database settings; only the seed has LOAD_TEST_SEED=yes and the SES mailbox simulator as LOAD_TEST_EMAIL."
  }

  assert {
    condition = alltrue([
      for t in aws_ecs_task_definition.load_test :
      { for s in jsondecode(t.container_definitions)[0].secrets : s.name => s.valueFrom } ==
      {
        DATABASE_USER     = "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock:username::"
        DATABASE_PASSWORD = "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock:password::"
      }
    ])
    error_message = "[#37 R3] The seed and report must take only the database user and password, from the RDS secret."
  }

  assert {
    condition = alltrue([
      for t in aws_ecs_task_definition.load_test :
      jsondecode(t.container_definitions)[0].logConfiguration.options["awslogs-group"] == "/ecs/peekaboo-load-test" &&
      jsondecode(t.container_definitions)[0].logConfiguration.options["awslogs-stream-prefix"] == "ecs"
    ])
    error_message = "[#37 R3] The seed and report must log to /ecs/peekaboo-load-test, streams ecs/<container>/<task>."
  }

  assert {
    condition = (
      alltrue([
        for t in concat(values(aws_ecs_task_definition.load_test), aws_ecs_task_definition.load_shop) :
        t.execution_role_arn == aws_iam_role.load_test_execution[0].arn
      ]) &&
      jsondecode(aws_iam_role.load_test_execution[0].assume_role_policy).Statement[0].Principal.Service == "ecs-tasks.amazonaws.com"
    )
    error_message = "[#37 R3] The load test's tasks must use their own execution role, which only ECS tasks may take."
  }

  # Each action only on its own resources. GetAuthorizationToken has no resource of its own.
  assert {
    condition = alltrue(flatten([
      for s in jsondecode(aws_iam_role_policy.load_test_execution[0].policy).Statement : [
        for a in flatten([s.Action]) : s.Effect == "Allow" && (
          a == "ecr:GetAuthorizationToken" ? toset(flatten([s.Resource])) == toset(["*"]) :
          contains(["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"], a) ? toset(flatten([s.Resource])) == toset([aws_ecr_repository.api.arn]) :
          a == "secretsmanager:GetSecretValue" ? toset(flatten([s.Resource])) == toset(["arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock"]) :
          contains(["logs:CreateLogStream", "logs:PutLogEvents"], a) ? toset(flatten([s.Resource])) == toset(["${aws_cloudwatch_log_group.load_test[0].arn}:*"]) :
          false
        )
      ]
    ]))
    error_message = "[#37 R3] The load test's execution role may only pull the API image, read the RDS secret and write the load test's log group."
  }
}

run "r4_only_the_load_shop_is_exempt" {
  command = apply

  variables {
    load_test              = true
    services_desired_count = 1
    api_desired_count      = 1
  }

  # No task sets anything that lifts the address checks or fakes a service.
  assert {
    condition = length(setintersection(
      toset(flatten([
        for t in concat(
          values(aws_ecs_task_definition.service), values(aws_ecs_task_definition.load_test),
          aws_ecs_task_definition.load_shop, [aws_ecs_task_definition.api, aws_ecs_task_definition.migrate],
        ) : [for e in jsondecode(t.container_definitions)[0].environment : e.name]
      ])),
      toset(["ALLOWED_INTERNAL_HOSTS", "TEST_MODE", "FAKE_INBOX_URL", "SQS_ENDPOINT", "SES_ENDPOINT", "SCHEDULER_SPREAD_DELAYS"])
    )) == 0
    error_message = "[#37 R4] With load_test no task may set ALLOWED_INTERNAL_HOSTS, TEST_MODE, FAKE_INBOX_URL, SQS_ENDPOINT, SES_ENDPOINT or SCHEDULER_SPREAD_DELAYS."
  }

  # Paired: the services keep their production settings.
  assert {
    condition = alltrue([
      for t in concat(values(aws_ecs_task_definition.service), [aws_ecs_task_definition.api]) :
      contains([for e in jsondecode(t.container_definitions)[0].environment : "${e.name}=${e.value}"], "NODE_ENV=production")
    ]) && length(aws_ecs_task_definition.service) == 5
    error_message = "[#37 R4] With load_test every service must keep NODE_ENV=production."
  }

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.service["alert-sender"].container_definitions)[0].environment : e.name => e.value }["EMAIL_SENDER"] == "ses"
    )
    error_message = "[#37 R4] With load_test the Alert sender must still send through SES."
  }

  # The workers' group is unchanged.
  assert {
    condition = (
      length(aws_security_group.worker.ingress) == 0 &&
      length(aws_security_group.worker.egress) == 0 &&
      toset([for r in aws_vpc_security_group_egress_rule.worker_out : r.cidr_ipv4]) == toset([
        "0.0.0.0/5", "8.0.0.0/7", "11.0.0.0/8", "12.0.0.0/6", "16.0.0.0/4", "32.0.0.0/3", "64.0.0.0/2", "128.0.0.0/1",
      ]) &&
      aws_vpc_security_group_egress_rule.worker_to_db.referenced_security_group_id == aws_security_group.db.id &&
      alltrue([
        for k in ["first-check-worker", "plain-check-worker", "browser-check-worker"] :
        toset(aws_ecs_service.service[k].network_configuration[0].security_groups) == toset([aws_security_group.worker.id])
      ])
    )
    error_message = "[#37 R4] With load_test the workers must stay in the worker group, with its rules unchanged."
  }

  # Only the shop's own group opens 8080, from anywhere.
  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.load_shop[0].security_group_id == aws_security_group.load_shop[0].id &&
      aws_vpc_security_group_ingress_rule.load_shop[0].ip_protocol == "tcp" &&
      aws_vpc_security_group_ingress_rule.load_shop[0].from_port == 8080 &&
      aws_vpc_security_group_ingress_rule.load_shop[0].to_port == 8080 &&
      aws_vpc_security_group_ingress_rule.load_shop[0].cidr_ipv4 == "0.0.0.0/0" &&
      aws_security_group.load_shop[0].vpc_id == aws_vpc.main.id &&
      aws_security_group.load_shop[0].name == "peekaboo-load-shop" &&
      length(aws_security_group.load_shop[0].ingress) == 0 &&
      !contains([aws_security_group.app.id, aws_security_group.worker.id, aws_security_group.db.id], aws_security_group.load_shop[0].id)
    )
    error_message = "[#37 R4] Only the load shop's own group, peekaboo-load-shop, may open TCP 8080, from anywhere."
  }

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.api_from_link.security_group_id == aws_security_group.app.id &&
      aws_vpc_security_group_ingress_rule.api_from_link.from_port == 3000 &&
      aws_vpc_security_group_ingress_rule.api_from_link.referenced_security_group_id == aws_security_group.api_link.id
    )
    error_message = "[#37 R4] With load_test the app group must still take only port 3000 from the VPC link."
  }
}

run "r7_outputs_for_the_script" {
  command = apply

  variables {
    load_test = true
  }

  assert {
    condition = (
      output.api_image_tag == "0123456789abcdef0123456789abcdef01234567" &&
      output.load_test_seed_task_definition == "peekaboo-load-test-seed" &&
      output.load_test_report_task_definition == "peekaboo-load-test-report" &&
      output.load_test_log_group_name == "/ecs/peekaboo-load-test" &&
      output.migrate_security_group_id == aws_security_group.app.id
    )
    error_message = "[#37 R7] The outputs must give the deployed image tag, the seed and report families, their log group and the app security group."
  }
}
