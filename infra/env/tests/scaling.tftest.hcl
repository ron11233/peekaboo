# Worker scaling of ticket #35: each of the three workers scales between a minimum and a maximum
# number of tasks on the jobs waiting in its own queue, through two CloudWatch alarms and two step
# scaling policies. Checked against a mock AWS provider: nothing is created and no AWS credentials
# are needed. The variables without a default come from tests/terraform.tfvars,
# tests/services.auto.tfvars and tests/alarms.auto.tfvars.
#
# A step is written "lower:upper:tasks", with the bounds relative to the alarm's threshold and "-"
# for no bound.

mock_provider "aws" {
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

# Each scaling policy with an ARN of the form AWS gives it: the alarms refuse the mock's random ones.
override_resource {
  target = aws_appautoscaling_policy.scale_out["plain-check-worker"]
  values = { arn = "arn:aws:autoscaling:eu-north-1:000000000000:scalingPolicy:mock:resource/ecs/service/peekaboo/peekaboo-plain-check-worker:policyName/peekaboo-plain-check-worker-scale-out" }
}

override_resource {
  target = aws_appautoscaling_policy.scale_in["plain-check-worker"]
  values = { arn = "arn:aws:autoscaling:eu-north-1:000000000000:scalingPolicy:mock:resource/ecs/service/peekaboo/peekaboo-plain-check-worker:policyName/peekaboo-plain-check-worker-scale-in" }
}

override_resource {
  target = aws_appautoscaling_policy.scale_out["browser-check-worker"]
  values = { arn = "arn:aws:autoscaling:eu-north-1:000000000000:scalingPolicy:mock:resource/ecs/service/peekaboo/peekaboo-browser-check-worker:policyName/peekaboo-browser-check-worker-scale-out" }
}

override_resource {
  target = aws_appautoscaling_policy.scale_in["browser-check-worker"]
  values = { arn = "arn:aws:autoscaling:eu-north-1:000000000000:scalingPolicy:mock:resource/ecs/service/peekaboo/peekaboo-browser-check-worker:policyName/peekaboo-browser-check-worker-scale-in" }
}

override_resource {
  target = aws_appautoscaling_policy.scale_out["first-check-worker"]
  values = { arn = "arn:aws:autoscaling:eu-north-1:000000000000:scalingPolicy:mock:resource/ecs/service/peekaboo/peekaboo-first-check-worker:policyName/peekaboo-first-check-worker-scale-out" }
}

override_resource {
  target = aws_appautoscaling_policy.scale_in["first-check-worker"]
  values = { arn = "arn:aws:autoscaling:eu-north-1:000000000000:scalingPolicy:mock:resource/ecs/service/peekaboo/peekaboo-first-check-worker:policyName/peekaboo-first-check-worker-scale-in" }
}

run "r1_r2_scale_out_adds_the_steps_on_jobs_waiting_in_its_own_queue" {
  command = apply

  variables {
    services_desired_count = 1
  }

  assert {
    condition = (
      { for k, a in aws_cloudwatch_metric_alarm.scale_out : k => {
        name       = a.alarm_name
        namespace  = a.namespace
        metric     = a.metric_name
        dimensions = a.dimensions
        statistic  = a.statistic
        period     = a.period
        periods    = a.evaluation_periods
        datapoints = coalesce(a.datapoints_to_alarm, a.evaluation_periods)
        comparison = a.comparison_operator
        threshold  = a.threshold
        missing    = a.treat_missing_data
      } } ==
      { for k, q in {
        plain-check-worker   = { queue = aws_sqs_queue.plain_check.name, threshold = 10 }
        browser-check-worker = { queue = aws_sqs_queue.browser_check.name, threshold = 10 }
        first-check-worker   = { queue = aws_sqs_queue.first_check.name, threshold = 1 }
        } : k => {
        name       = "peekaboo-${k}-scale-out"
        namespace  = "AWS/SQS"
        metric     = "ApproximateNumberOfMessagesVisible"
        dimensions = tomap({ QueueName = q.queue })
        statistic  = "Maximum"
        period     = 60
        periods    = 1
        datapoints = 1
        comparison = "GreaterThanOrEqualToThreshold"
        threshold  = q.threshold
        missing    = "notBreaching"
      } }
    )
    error_message = "[R1][R2] Each worker must have one scale-out alarm on the maximum of jobs waiting in its own queue over 1 minute, at or above 10 (plain, browser) or 1 (first-check), with missing data counted as fine."
  }

  assert {
    condition = (
      { for k, p in aws_appautoscaling_policy.scale_out : k => {
        name       = p.name
        type       = p.policy_type
        adjustment = p.step_scaling_policy_configuration[0].adjustment_type
        cooldown   = p.step_scaling_policy_configuration[0].cooldown
        steps = toset([for s in p.step_scaling_policy_configuration[0].step_adjustment : join(":", [
          try(format("%g", tonumber(s.metric_interval_lower_bound)), "-"),
          try(format("%g", tonumber(s.metric_interval_upper_bound)), "-"),
          format("%d", s.scaling_adjustment),
        ])])
      } } ==
      {
        plain-check-worker = {
          name  = "peekaboo-plain-check-worker-scale-out", type = "StepScaling", adjustment = "ChangeInCapacity", cooldown = 60
          steps = toset(["0:40:1", "40:190:2", "190:-:4"])
        }
        browser-check-worker = {
          name  = "peekaboo-browser-check-worker-scale-out", type = "StepScaling", adjustment = "ChangeInCapacity", cooldown = 60
          steps = toset(["0:40:1", "40:190:2", "190:-:4"])
        }
        first-check-worker = {
          name  = "peekaboo-first-check-worker-scale-out", type = "StepScaling", adjustment = "ChangeInCapacity", cooldown = 60
          steps = toset(["0:9:1", "9:-:2"])
        }
      }
    )
    error_message = "[R1] Plain and browser workers must add 1 task at 10 jobs waiting, 2 at 50 and 4 at 200; the first-check worker 1 at 1 and 2 at 10; with a 60 s cooldown."
  }

  assert {
    condition = alltrue([
      for k, a in aws_cloudwatch_metric_alarm.scale_out :
      toset(a.alarm_actions) == toset([aws_appautoscaling_policy.scale_out[k].arn])
    ])
    error_message = "[R1][R2] Each scale-out alarm must start only its own worker's scale-out policy."
  }
}

run "r1_r2_scale_in_removes_one_after_5_minutes_with_nothing_waiting" {
  command = apply

  variables {
    services_desired_count = 1
  }

  assert {
    condition = (
      { for k, a in aws_cloudwatch_metric_alarm.scale_in : k => {
        name       = a.alarm_name
        namespace  = a.namespace
        metric     = a.metric_name
        dimensions = a.dimensions
        statistic  = a.statistic
        period     = a.period
        periods    = a.evaluation_periods
        datapoints = coalesce(a.datapoints_to_alarm, a.evaluation_periods)
        comparison = a.comparison_operator
        threshold  = a.threshold
        missing    = a.treat_missing_data
      } } ==
      { for k, q in {
        plain-check-worker   = aws_sqs_queue.plain_check.name
        browser-check-worker = aws_sqs_queue.browser_check.name
        first-check-worker   = aws_sqs_queue.first_check.name
        } : k => {
        name       = "peekaboo-${k}-scale-in"
        namespace  = "AWS/SQS"
        metric     = "ApproximateNumberOfMessagesVisible"
        dimensions = tomap({ QueueName = q })
        statistic  = "Maximum"
        period     = 60
        periods    = 5
        datapoints = 5
        comparison = "LessThanOrEqualToThreshold"
        threshold  = 0
        missing    = "breaching"
      } }
    )
    error_message = "[R1][R2] Each worker must have one scale-in alarm on its own queue: 0 jobs waiting in 5 one-minute periods in a row, with missing data counted as a breach."
  }

  assert {
    condition = (
      { for k, p in aws_appautoscaling_policy.scale_in : k => {
        name       = p.name
        type       = p.policy_type
        adjustment = p.step_scaling_policy_configuration[0].adjustment_type
        cooldown   = p.step_scaling_policy_configuration[0].cooldown
        steps = toset([for s in p.step_scaling_policy_configuration[0].step_adjustment : join(":", [
          try(format("%g", tonumber(s.metric_interval_lower_bound)), "-"),
          try(format("%g", tonumber(s.metric_interval_upper_bound)), "-"),
          format("%d", s.scaling_adjustment),
        ])])
      } } ==
      { for k in ["plain-check-worker", "browser-check-worker", "first-check-worker"] : k => {
        name       = "peekaboo-${k}-scale-in"
        type       = "StepScaling"
        adjustment = "ChangeInCapacity"
        cooldown   = 300
        steps      = toset(["-:0:-1"])
      } }
    )
    error_message = "[R1] Each worker's scale-in policy must remove 1 task, with a 300 s cooldown."
  }

  assert {
    condition = alltrue([
      for k, a in aws_cloudwatch_metric_alarm.scale_in :
      toset(a.alarm_actions) == toset([aws_appautoscaling_policy.scale_in[k].arn])
    ])
    error_message = "[R1][R2] Each scale-in alarm must start only its own worker's scale-in policy."
  }
}

run "r2_r4_three_scaling_targets_one_per_worker_service" {
  command = apply

  variables {
    services_desired_count = 1
  }

  assert {
    condition = (
      { for k, t in aws_appautoscaling_target.worker : k => {
        namespace = t.service_namespace
        dimension = t.scalable_dimension
        resource  = t.resource_id
      } } ==
      { for k in ["plain-check-worker", "browser-check-worker", "first-check-worker"] : k => {
        namespace = "ecs"
        dimension = "ecs:service:DesiredCount"
        resource  = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.service[k].name}"
      } }
    )
    error_message = "[R2][R4] There must be exactly three scaling targets, the desired counts of the three worker services, and none for the scheduler, the Alert sender or the API."
  }

  assert {
    condition = alltrue(flatten([
      for k, t in aws_appautoscaling_target.worker : [
        for p in [aws_appautoscaling_policy.scale_out[k], aws_appautoscaling_policy.scale_in[k]] : (
          p.service_namespace == t.service_namespace &&
          p.scalable_dimension == t.scalable_dimension &&
          p.resource_id == t.resource_id
        )
      ]
    ])) && length(aws_appautoscaling_policy.scale_out) == 3 && length(aws_appautoscaling_policy.scale_in) == 3
    error_message = "[R2] Each worker's two policies must scale only its own service."
  }
}

run "r3_min_and_max_with_one_task" {
  command = apply

  variables {
    services_desired_count = 1
  }

  assert {
    condition = (
      { for k, t in aws_appautoscaling_target.worker : k => [t.min_capacity, t.max_capacity] } ==
      {
        plain-check-worker   = [1, 10]
        browser-check-worker = [1, 5]
        first-check-worker   = [1, 3]
      }
    )
    error_message = "[R3] With services_desired_count = 1 the workers must scale between 1 and 10 (plain), 5 (browser) and 3 (first-check) tasks."
  }

  # The services keep the count Terraform sets.
  assert {
    condition = alltrue([
      for k in ["plain-check-worker", "browser-check-worker", "first-check-worker"] :
      aws_ecs_service.service[k].desired_count == 1 && aws_ecs_service.service[k].wait_for_steady_state == true
    ])
    error_message = "[R3] The worker services must still start with services_desired_count tasks and wait for them."
  }
}

run "r3_no_task_without_services_desired_count" {
  command = apply

  assert {
    condition = length(aws_appautoscaling_target.worker) == 3 && alltrue([
      for t in aws_appautoscaling_target.worker : t.min_capacity == 0 && t.max_capacity == 0
    ])
    error_message = "[R3] Without services_desired_count (before the migrations) scaling must start no task: minimum and maximum 0."
  }
}

run "r3_max_follows_worker_scaling" {
  command = apply

  variables {
    services_desired_count = 1
    worker_scaling = {
      plain-check-worker = {
        max = 20
        add = [{ waiting = 10, tasks = 1 }, { waiting = 50, tasks = 2 }, { waiting = 200, tasks = 4 }]
      }
      browser-check-worker = {
        max = 7
        add = [{ waiting = 10, tasks = 1 }, { waiting = 50, tasks = 2 }, { waiting = 200, tasks = 4 }]
      }
      first-check-worker = {
        max = 4
        add = [{ waiting = 1, tasks = 1 }, { waiting = 10, tasks = 2 }]
      }
    }
  }

  assert {
    condition = (
      { for k, t in aws_appautoscaling_target.worker : k => [t.min_capacity, t.max_capacity] } ==
      {
        plain-check-worker   = [1, 20]
        browser-check-worker = [1, 7]
        first-check-worker   = [1, 4]
      }
    )
    error_message = "[R3] worker_scaling must set each worker's maximum."
  }
}

run "r1_steps_follow_worker_scaling" {
  command = apply

  variables {
    services_desired_count = 1
    worker_scaling = {
      plain-check-worker = {
        max = 10
        add = [{ waiting = 5, tasks = 2 }, { waiting = 30, tasks = 3 }]
      }
      browser-check-worker = {
        max = 5
        add = [{ waiting = 10, tasks = 1 }, { waiting = 50, tasks = 2 }, { waiting = 200, tasks = 4 }]
      }
      first-check-worker = {
        max = 3
        add = [{ waiting = 1, tasks = 1 }, { waiting = 10, tasks = 2 }]
      }
    }
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.scale_out["plain-check-worker"].threshold == 5 &&
      toset([for s in aws_appautoscaling_policy.scale_out["plain-check-worker"].step_scaling_policy_configuration[0].step_adjustment : join(":", [
        try(format("%g", tonumber(s.metric_interval_lower_bound)), "-"),
        try(format("%g", tonumber(s.metric_interval_upper_bound)), "-"),
        format("%d", s.scaling_adjustment),
      ])]) == toset(["0:25:2", "25:-:3"])
    )
    error_message = "[R1] worker_scaling must set the jobs waiting at which a worker adds tasks, and how many."
  }
}

run "r3_worker_scaling_must_name_the_three_workers" {
  command = plan

  variables {
    worker_scaling = {
      plain-check-worker = {
        max = 10
        add = [{ waiting = 10, tasks = 1 }]
      }
    }
  }

  expect_failures = [var.worker_scaling]
}

run "r4_scaling_alarms_send_no_email" {
  command = apply

  variables {
    services_desired_count = 1
  }

  assert {
    condition = alltrue([
      for a in concat(values(aws_cloudwatch_metric_alarm.scale_out), values(aws_cloudwatch_metric_alarm.scale_in)) : (
        a.actions_enabled != false &&
        length(a.alarm_actions) == 1 &&
        !contains(a.alarm_actions, aws_sns_topic.alarms.arn) &&
        alltrue([for action in a.alarm_actions : !startswith(action, "arn:aws:sns:")]) &&
        length(coalesce(a.ok_actions, [])) == 0 &&
        length(coalesce(a.insufficient_data_actions, [])) == 0
      )
    ]) && length(aws_cloudwatch_metric_alarm.scale_out) == 3 && length(aws_cloudwatch_metric_alarm.scale_in) == 3
    error_message = "[R4] The six scaling alarms must only start their scaling policy: no SNS topic and no OK or insufficient-data action."
  }
}

run "r4_workers_get_120_seconds_to_stop" {
  command = apply

  assert {
    condition = (
      { for k, t in aws_ecs_task_definition.service : k => try(jsondecode(t.container_definitions)[0].stopTimeout, null) } ==
      {
        scheduler            = null
        plain-check-worker   = 120
        browser-check-worker = 120
        first-check-worker   = 120
        alert-sender         = null
      }
    )
    error_message = "[R4] The three workers' containers must have stopTimeout 120, so a job in progress can finish when scaling in, and the scheduler and the Alert sender none."
  }

  assert {
    condition     = try(jsondecode(aws_ecs_task_definition.api.container_definitions)[0].stopTimeout, null) == null
    error_message = "[R4] The API's container must have no stopTimeout."
  }
}
