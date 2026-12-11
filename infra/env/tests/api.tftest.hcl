# The deployed API of ticket #32: registry, first-Check queue, secrets, ECS, Cloud Map, VPC link and
# HTTP API, checked against a mock AWS provider. Nothing is created and no AWS credentials are needed.
# The variables without a default come from tests/terraform.tfvars.

# The task definitions and the service accept only valid ARNs, which the mock does not make up by
# itself.
mock_provider "aws" {
  mock_resource "aws_appautoscaling_policy" { defaults = { arn = "arn:aws:autoscaling:eu-north-1:000000000000:scalingPolicy:mock:resource/ecs/service/peekaboo/mock:policyName/mock" } }
  mock_resource "aws_service_discovery_service" {
    defaults = {
      arn = "arn:aws:servicediscovery:eu-north-1:000000000000:service/srv-mock"
    }
  }
}

override_resource {
  target = aws_iam_role.execution
  values = {
    arn = "arn:aws:iam::000000000000:role/mock-execution"
  }
}

override_resource {
  target = aws_iam_role.task
  values = {
    arn = "arn:aws:iam::000000000000:role/mock-task"
  }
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
    address = "peekaboo.mock.eu-north-1.rds.amazonaws.com"
    master_user_secret = [{
      kms_key_id    = "alias/aws/secretsmanager"
      secret_arn    = "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock"
      secret_status = "active"
    }]
  }
}

run "r5_resources_exist" {
  command = apply

  assert {
    condition     = aws_ecr_repository.api.name != "" && aws_ecs_cluster.main.name != ""
    error_message = "[R5] The ECR repository and the ECS cluster must exist."
  }

  assert {
    condition = (
      aws_ecs_service.api.cluster == aws_ecs_cluster.main.id &&
      aws_ecs_service.api.task_definition == aws_ecs_task_definition.api.arn &&
      aws_ecs_service.api.launch_type == "FARGATE"
    )
    error_message = "[R5] The API service must run the API task definition on Fargate in the cluster."
  }

  assert {
    condition = (
      aws_service_discovery_service.api.dns_config[0].namespace_id == aws_service_discovery_private_dns_namespace.main.id &&
      aws_service_discovery_private_dns_namespace.main.vpc == aws_vpc.main.id &&
      anytrue([for r in aws_service_discovery_service.api.dns_config[0].dns_records : r.type == "SRV"])
    )
    error_message = "[R5] The API must be registered in Cloud Map in the VPC, with SRV records for its port."
  }

  assert {
    condition = (
      length(aws_ecs_service.api.service_registries) == 1 &&
      aws_ecs_service.api.service_registries[0].registry_arn == aws_service_discovery_service.api.arn &&
      aws_ecs_service.api.service_registries[0].container_name == "api" &&
      aws_ecs_service.api.service_registries[0].container_port == 3000
    )
    error_message = "[R5] The API service must register container api, port 3000, in Cloud Map."
  }

  assert {
    condition = (
      aws_apigatewayv2_api.api.protocol_type == "HTTP" &&
      toset(aws_apigatewayv2_vpc_link.api.subnet_ids) == toset(aws_subnet.public[*].id) &&
      toset(aws_apigatewayv2_vpc_link.api.security_group_ids) == toset([aws_security_group.api_link.id])
    )
    error_message = "[R5] There must be an HTTP API and a VPC link in the public subnets with its own security group."
  }

  assert {
    condition = (
      aws_apigatewayv2_integration.api.api_id == aws_apigatewayv2_api.api.id &&
      aws_apigatewayv2_integration.api.integration_type == "HTTP_PROXY" &&
      aws_apigatewayv2_integration.api.connection_type == "VPC_LINK" &&
      aws_apigatewayv2_integration.api.connection_id == aws_apigatewayv2_vpc_link.api.id &&
      aws_apigatewayv2_integration.api.integration_uri == aws_service_discovery_service.api.arn
    )
    error_message = "[R5] The HTTP API must send requests through the VPC link to the Cloud Map service."
  }

  assert {
    condition = (
      aws_apigatewayv2_route.api.api_id == aws_apigatewayv2_api.api.id &&
      aws_apigatewayv2_route.api.route_key == "$default" &&
      aws_apigatewayv2_route.api.target == "integrations/${aws_apigatewayv2_integration.api.id}" &&
      aws_apigatewayv2_stage.api.api_id == aws_apigatewayv2_api.api.id &&
      aws_apigatewayv2_stage.api.name == "$default" &&
      aws_apigatewayv2_stage.api.auto_deploy == true
    )
    error_message = "[R5] Every request must reach the integration through the default route and stage."
  }
}

run "r5_first_check_queue_and_dead_letter_queue" {
  command = apply

  # The same settings as localstack/init/ready.d/first-check-queue.sh.
  assert {
    condition = (
      aws_sqs_queue.first_check.visibility_timeout_seconds == 120 &&
      jsondecode(aws_sqs_queue.first_check.redrive_policy).deadLetterTargetArn == aws_sqs_queue.first_check_dead.arn &&
      tonumber(jsondecode(aws_sqs_queue.first_check.redrive_policy).maxReceiveCount) == 4
    )
    error_message = "[R5] The first-Check queue must hide a taken job for 2 minutes and move it to its dead-letter queue after 4 deliveries."
  }

  assert {
    condition     = aws_sqs_queue.first_check_dead.message_retention_seconds == 1209600
    error_message = "[R5] The dead-letter queue must keep a job 14 days."
  }
}

run "r5_auth_token_secret_is_generated" {
  command = apply

  assert {
    condition = (
      aws_secretsmanager_secret_version.auth_token.secret_id == aws_secretsmanager_secret.auth_token.id &&
      length(aws_secretsmanager_secret_version.auth_token.secret_string) >= 32
    )
    error_message = "[R5] Terraform must generate AUTH_TOKEN_SECRET, at least 32 characters, into Secrets Manager."
  }

  # Otherwise the next `up` after `down` fails: the name stays taken during the recovery window.
  assert {
    condition     = aws_secretsmanager_secret.auth_token.recovery_window_in_days == 0
    error_message = "[R10] down must delete the secret at once."
  }
}

run "r6_api_task_definition" {
  command = apply

  assert {
    condition = (
      aws_ecs_task_definition.api.runtime_platform[0].cpu_architecture == "ARM64" &&
      aws_ecs_task_definition.api.runtime_platform[0].operating_system_family == "LINUX"
    )
    error_message = "[R6] The API task must run on ARM64 Linux."
  }

  assert {
    condition = (
      tonumber(aws_ecs_task_definition.api.cpu) == 256 &&
      tonumber(aws_ecs_task_definition.api.memory) == 512 &&
      aws_ecs_task_definition.api.network_mode == "awsvpc" &&
      toset(aws_ecs_task_definition.api.requires_compatibilities) == toset(["FARGATE"])
    )
    error_message = "[R6] The API task must be a Fargate task of 0.25 vCPU and 0.5 GB."
  }

  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.api.container_definitions)[0].name == "api" &&
      jsondecode(aws_ecs_task_definition.api.container_definitions)[0].image == "${aws_ecr_repository.api.repository_url}:0123456789abcdef0123456789abcdef01234567"
    )
    error_message = "[R6] The API container must run the image from ECR with the given tag."
  }

  assert {
    condition = anytrue([
      for p in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].portMappings : p.containerPort == 3000
    ])
    error_message = "[R6] The API container must expose port 3000."
  }

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name => e.value } ==
      {
        NODE_ENV              = "production"
        DATABASE_SSL          = "verify"
        DATABASE_HOST         = "peekaboo.mock.eu-north-1.rds.amazonaws.com"
        DATABASE_PORT         = "5432"
        DATABASE_NAME         = "peekaboo"
        GOOGLE_CLIENT_ID      = "test-client-id.apps.googleusercontent.com"
        FIRST_CHECK_QUEUE_URL = aws_sqs_queue.first_check.url
        AWS_REGION            = "eu-north-1"
      }
    )
    error_message = "[R6][R7] The API container must have exactly the listed settings, with NODE_ENV=production."
  }

  assert {
    condition = (
      { for s in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].secrets : s.name => s.valueFrom } ==
      {
        DATABASE_USER     = "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock:username::"
        DATABASE_PASSWORD = "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock:password::"
        AUTH_TOKEN_SECRET = aws_secretsmanager_secret.auth_token.arn
      }
    )
    error_message = "[R6] The database user and password must come from the RDS secret, and AUTH_TOKEN_SECRET from its secret."
  }

  assert {
    condition = (
      strcontains(join(" ", jsondecode(aws_ecs_task_definition.api.container_definitions)[0].healthCheck.command), "/health") &&
      strcontains(join(" ", jsondecode(aws_ecs_task_definition.api.container_definitions)[0].healthCheck.command), "node")
    )
    error_message = "[R6] The API container must have a health check on GET /health, with node."
  }

  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.api.container_definitions)[0].logConfiguration.logDriver == "awslogs" &&
      jsondecode(aws_ecs_task_definition.api.container_definitions)[0].logConfiguration.options["awslogs-group"] == aws_cloudwatch_log_group.api.name
    )
    error_message = "[R6] The API container must log to the Terraform-managed log group."
  }

  assert {
    condition = (
      aws_ecs_task_definition.api.execution_role_arn == aws_iam_role.execution.arn &&
      aws_ecs_task_definition.api.task_role_arn == aws_iam_role.task.arn
    )
    error_message = "[R9] The API task must use the execution role and the task role."
  }
}

run "r7_no_test_controls_or_local_endpoints" {
  command = apply

  assert {
    condition = length(setintersection(
      toset(concat(
        [for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : e.name],
        [for s in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].secrets : s.name],
        [for e in jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].environment : e.name],
      )),
      toset(["TEST_MODE", "ALLOWED_INTERNAL_HOSTS", "FAKE_INBOX_URL", "SQS_ENDPOINT"])
    )) == 0
    error_message = "[R7] No task may set TEST_MODE, ALLOWED_INTERNAL_HOSTS, FAKE_INBOX_URL or SQS_ENDPOINT."
  }

  # Paired: the settings are visible here.
  assert {
    condition = contains(
      [for e in jsondecode(aws_ecs_task_definition.api.container_definitions)[0].environment : "${e.name}=${e.value}"],
      "NODE_ENV=production"
    )
    error_message = "[R7] The API task must set NODE_ENV=production."
  }
}

run "r12_migrate_task_definition" {
  command = apply

  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].image ==
      jsondecode(aws_ecs_task_definition.api.container_definitions)[0].image &&
      aws_ecs_task_definition.migrate.runtime_platform[0].cpu_architecture == "ARM64" &&
      aws_ecs_task_definition.migrate.network_mode == "awsvpc" &&
      toset(aws_ecs_task_definition.migrate.requires_compatibilities) == toset(["FARGATE"])
    )
    error_message = "[R12] The migrate task must run the API image on ARM64 Fargate."
  }

  assert {
    condition     = jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].command == ["npm", "run", "migration:run"]
    error_message = "[R12] The migrate task must run the migrations."
  }

  assert {
    condition = (
      { for e in jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].environment : e.name => e.value } ==
      {
        NODE_ENV      = "production"
        DATABASE_SSL  = "verify"
        DATABASE_HOST = "peekaboo.mock.eu-north-1.rds.amazonaws.com"
        DATABASE_PORT = "5432"
        DATABASE_NAME = "peekaboo"
      } &&
      { for s in jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].secrets : s.name => s.valueFrom } ==
      {
        DATABASE_USER     = "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock:username::"
        DATABASE_PASSWORD = "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock:password::"
      }
    )
    error_message = "[R12] The migrate task must have the database settings, over verified SSL."
  }

  assert {
    condition = (
      aws_ecs_task_definition.migrate.execution_role_arn == aws_iam_role.execution.arn &&
      jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].logConfiguration.options["awslogs-group"] == aws_cloudwatch_log_group.api.name
    )
    error_message = "[R12] The migrate task must use the execution role and log to the managed log group."
  }
}

run "r8_network_and_port_3000_only_from_the_vpc_link" {
  command = apply

  assert {
    condition = (
      toset(aws_ecs_service.api.network_configuration[0].subnets) == toset(aws_subnet.public[*].id) &&
      aws_ecs_service.api.network_configuration[0].assign_public_ip == true &&
      toset(aws_ecs_service.api.network_configuration[0].security_groups) == toset([aws_security_group.app.id])
    )
    error_message = "[R8] The API task must run in the public subnets with a public IP, in the app security group that the database allows."
  }

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.api_from_link.security_group_id == aws_security_group.app.id &&
      aws_vpc_security_group_ingress_rule.api_from_link.referenced_security_group_id == aws_security_group.api_link.id &&
      aws_vpc_security_group_ingress_rule.api_from_link.ip_protocol == "tcp" &&
      aws_vpc_security_group_ingress_rule.api_from_link.from_port == 3000 &&
      aws_vpc_security_group_ingress_rule.api_from_link.to_port == 3000
    )
    error_message = "[R8] Port 3000 of the app security group must be open to the VPC link's security group."
  }

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.api_from_link.cidr_ipv4 == null &&
      aws_vpc_security_group_ingress_rule.api_from_link.cidr_ipv6 == null &&
      aws_vpc_security_group_ingress_rule.api_from_link.prefix_list_id == null &&
      length(aws_security_group.app.ingress) == 0
    )
    error_message = "[R8] The app security group must not accept any address range."
  }
}

run "r9_roles_allow_only_what_is_listed" {
  command = apply

  assert {
    condition = (
      alltrue([for s in jsondecode(aws_iam_role_policy.task.policy).Statement : s.Effect == "Allow"]) &&
      toset(flatten([for s in jsondecode(aws_iam_role_policy.task.policy).Statement : s.Action])) == toset(["sqs:SendMessage"]) &&
      toset(flatten([for s in jsondecode(aws_iam_role_policy.task.policy).Statement : s.Resource])) == toset([aws_sqs_queue.first_check.arn]) &&
      aws_iam_role_policy.task.role == aws_iam_role.task.id
    )
    error_message = "[R9] The task role may only send to the first-Check queue."
  }

  assert {
    condition = (
      alltrue([for s in jsondecode(aws_iam_role_policy.execution.policy).Statement : s.Effect == "Allow"]) &&
      aws_iam_role_policy.execution.role == aws_iam_role.execution.id &&
      toset(flatten([for s in jsondecode(aws_iam_role_policy.execution.policy).Statement : s.Action])) == toset([
        "ecr:GetAuthorizationToken",
        "ecr:BatchCheckLayerAvailability",
        "ecr:GetDownloadUrlForLayer",
        "ecr:BatchGetImage",
        "secretsmanager:GetSecretValue",
        "logs:CreateLogStream",
        "logs:PutLogEvents",
      ])
    )
    error_message = "[R9] The execution role may only pull from ECR, read secrets and write logs."
  }

  # Each action only on its own resources. GetAuthorizationToken has no resource of its own.
  assert {
    condition = alltrue(flatten([
      for s in jsondecode(aws_iam_role_policy.execution.policy).Statement : [
        for a in flatten([s.Action]) : (
          a == "ecr:GetAuthorizationToken" ? toset(flatten([s.Resource])) == toset(["*"]) :
          startswith(a, "ecr:") ? toset(flatten([s.Resource])) == toset([aws_ecr_repository.api.arn]) :
          startswith(a, "secretsmanager:") ? toset(flatten([s.Resource])) == toset([
            aws_secretsmanager_secret.auth_token.arn,
            "arn:aws:secretsmanager:eu-north-1:000000000000:secret:rds!db-mock",
          ]) :
          toset(flatten([s.Resource])) == toset(["${aws_cloudwatch_log_group.api.arn}:*"])
        )
      ]
    ]))
    error_message = "[R9] The execution role may pull only its repository, read only the two secrets and write only its log group."
  }

  assert {
    condition = alltrue([
      for r in [aws_iam_role.task, aws_iam_role.execution] :
      jsondecode(r.assume_role_policy).Statement[0].Principal.Service == "ecs-tasks.amazonaws.com"
    ])
    error_message = "[R9] Only ECS tasks may take the roles."
  }
}

run "r10_down_removes_everything" {
  command = apply

  assert {
    condition     = aws_ecr_repository.api.force_delete == true
    error_message = "[R10] down must delete the ECR repository even with images in it."
  }

  assert {
    condition     = aws_cloudwatch_log_group.api.retention_in_days == 7
    error_message = "[R10] The log group must be managed by Terraform and keep logs 7 days."
  }
}

run "r21_desired_count_defaults_to_zero" {
  command = apply

  assert {
    condition     = aws_ecs_service.api.desired_count == 0
    error_message = "[R21] Without api_desired_count the API service must run no task."
  }

  assert {
    condition     = aws_ecs_service.api.wait_for_steady_state == true
    error_message = "[R21] apply must wait until the API is healthy."
  }
}

run "r21_desired_count_one" {
  command = apply

  variables {
    api_desired_count = 1
  }

  assert {
    condition     = aws_ecs_service.api.desired_count == 1
    error_message = "[R21] api_desired_count = 1 must run one API task."
  }
}

run "r11_outputs_for_env_sh" {
  command = apply

  assert {
    condition = (
      output.api_url == aws_apigatewayv2_api.api.api_endpoint &&
      output.ecr_repository_url == aws_ecr_repository.api.repository_url &&
      output.ecs_cluster_name == aws_ecs_cluster.main.name &&
      output.migrate_task_definition == aws_ecs_task_definition.migrate.family &&
      output.migrate_subnet_ids == join(",", aws_subnet.public[*].id) &&
      output.migrate_security_group_id == aws_security_group.app.id &&
      output.log_group_name == aws_cloudwatch_log_group.api.name
    )
    error_message = "[R11] The outputs env.sh uses must be there."
  }
}
