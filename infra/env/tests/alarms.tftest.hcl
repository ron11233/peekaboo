# The operator alarms of ticket #34: one SNS topic that emails alarm_email, and 11 CloudWatch alarms
# on the queues and on the metrics that the scheduler and the Alert sender print. Checked against a
# mock AWS provider: nothing is created and no AWS credentials are needed. alarm_email comes from
# tests/alarms.auto.tfvars, the other variables from tests/terraform.tfvars and
# tests/services.auto.tfvars.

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

run "r1_oldest_job_over_5_minutes_one_alarm_per_queue" {
  command = apply

  assert {
    condition = (
      { for a in aws_cloudwatch_metric_alarm.oldest_job : a.dimensions["QueueName"] => {
        namespace  = a.namespace
        metric     = a.metric_name
        statistic  = a.statistic
        period     = a.period
        periods    = a.evaluation_periods
        comparison = a.comparison_operator
        threshold  = a.threshold
        missing    = a.treat_missing_data
        dimensions = join(",", keys(a.dimensions))
      } } ==
      { for q in [aws_sqs_queue.first_check, aws_sqs_queue.plain_check, aws_sqs_queue.browser_check] : q.name => {
        namespace  = "AWS/SQS"
        metric     = "ApproximateAgeOfOldestMessage"
        statistic  = "Maximum"
        period     = 60
        periods    = 1
        comparison = "GreaterThanThreshold"
        threshold  = 300
        missing    = "notBreaching"
        dimensions = "QueueName"
      } }
    )
    error_message = "[R1] Each of the three job queues must have one alarm on its oldest job over 300 s (maximum over 1 minute), with missing data counted as fine."
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.oldest_job) == 3
    error_message = "[R1] There must be exactly one oldest-job alarm for each job queue."
  }
}

run "r2_any_dead_letter_message_one_alarm_per_dead_letter_queue" {
  command = apply

  assert {
    condition = (
      { for a in aws_cloudwatch_metric_alarm.dead_letters : a.dimensions["QueueName"] => {
        namespace  = a.namespace
        metric     = a.metric_name
        statistic  = a.statistic
        period     = a.period
        periods    = a.evaluation_periods
        comparison = a.comparison_operator
        threshold  = a.threshold
        missing    = a.treat_missing_data
      } } ==
      { for q in [aws_sqs_queue.first_check_dead, aws_sqs_queue.plain_check_dead, aws_sqs_queue.browser_check_dead] : q.name => {
        namespace  = "AWS/SQS"
        metric     = "ApproximateNumberOfMessagesVisible"
        statistic  = "Maximum"
        period     = 60
        periods    = 1
        comparison = "GreaterThanThreshold"
        threshold  = 0
        missing    = "notBreaching"
      } }
    )
    error_message = "[R2] Each of the three dead-letter queues must have one alarm on any visible message, with missing data counted as fine."
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.dead_letters) == 3
    error_message = "[R2] There must be exactly one dead-letter alarm for each dead-letter queue."
  }
}

run "r3_alert_unsent_over_10_minutes" {
  command = apply

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.alert_unsent.namespace == "Peekaboo" &&
      aws_cloudwatch_metric_alarm.alert_unsent.metric_name == "OldestUnsentAlertSeconds" &&
      length(coalesce(aws_cloudwatch_metric_alarm.alert_unsent.dimensions, {})) == 0 &&
      aws_cloudwatch_metric_alarm.alert_unsent.statistic == "Maximum" &&
      aws_cloudwatch_metric_alarm.alert_unsent.period == 60 &&
      aws_cloudwatch_metric_alarm.alert_unsent.evaluation_periods == 3 &&
      coalesce(aws_cloudwatch_metric_alarm.alert_unsent.datapoints_to_alarm, 3) == 3 &&
      aws_cloudwatch_metric_alarm.alert_unsent.comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.alert_unsent.threshold == 600
    )
    error_message = "[R3] The unsent-Alert alarm must fire when the oldest unsent Alert is over 600 s old in 3 one-minute periods in a row."
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.alert_unsent.treat_missing_data == "breaching"
    error_message = "[R3] Missing OldestUnsentAlertSeconds data must count as a breach: the Alert sender may have stopped."
  }

  assert {
    condition     = strcontains(lower(aws_cloudwatch_metric_alarm.alert_unsent.alarm_description), "not running")
    error_message = "[R3] The unsent-Alert alarm's description must say that the Alert sender may not be running."
  }
}

run "r4_alert_set_aside" {
  command = apply

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.alert_set_aside.namespace == "Peekaboo" &&
      aws_cloudwatch_metric_alarm.alert_set_aside.metric_name == "AlertsSetAside" &&
      length(coalesce(aws_cloudwatch_metric_alarm.alert_set_aside.dimensions, {})) == 0 &&
      aws_cloudwatch_metric_alarm.alert_set_aside.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.alert_set_aside.period == 300 &&
      aws_cloudwatch_metric_alarm.alert_set_aside.evaluation_periods == 1 &&
      aws_cloudwatch_metric_alarm.alert_set_aside.comparison_operator == "GreaterThanOrEqualToThreshold" &&
      aws_cloudwatch_metric_alarm.alert_set_aside.threshold == 1 &&
      aws_cloudwatch_metric_alarm.alert_set_aside.treat_missing_data == "notBreaching"
    )
    error_message = "[R4] The set-aside alarm must fire on a sum of 1 or more AlertsSetAside in a 5-minute period, and clear itself after."
  }
}

run "r5_scheduler_not_run_for_5_minutes" {
  command = apply

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.scheduler_stopped.alarm_name == "peekaboo-scheduler-stopped" &&
      aws_cloudwatch_metric_alarm.scheduler_stopped.namespace == "Peekaboo" &&
      aws_cloudwatch_metric_alarm.scheduler_stopped.metric_name == "SchedulerRuns" &&
      length(coalesce(aws_cloudwatch_metric_alarm.scheduler_stopped.dimensions, {})) == 0 &&
      aws_cloudwatch_metric_alarm.scheduler_stopped.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.scheduler_stopped.period == 60 &&
      aws_cloudwatch_metric_alarm.scheduler_stopped.evaluation_periods == 5 &&
      coalesce(aws_cloudwatch_metric_alarm.scheduler_stopped.datapoints_to_alarm, 5) == 5 &&
      aws_cloudwatch_metric_alarm.scheduler_stopped.comparison_operator == "LessThanThreshold" &&
      aws_cloudwatch_metric_alarm.scheduler_stopped.threshold == 1
    )
    error_message = "[R5] The scheduler alarm must fire when the sum of SchedulerRuns is below 1 in each of 5 one-minute periods."
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.scheduler_stopped.treat_missing_data == "breaching"
    error_message = "[R5] Missing SchedulerRuns data must count as a breach: a stopped scheduler prints nothing."
  }
}

run "r6_rates_of_changes_and_failures_across_15_minutes" {
  command = apply

  # For each rate alarm: its threshold, the metric it divides by Checks, and its metric math.
  assert {
    condition = alltrue([
      for pair in [
        [aws_cloudwatch_metric_alarm.check_rate["changed"], "ChecksChanged", 0.2],
        [aws_cloudwatch_metric_alarm.check_rate["failed"], "ChecksFailed", 0.3],
        ] : (
        pair[0].comparison_operator == "GreaterThanThreshold" &&
        pair[0].threshold == pair[2] &&
        pair[0].evaluation_periods == 1 &&
        pair[0].treat_missing_data == "notBreaching" &&
        pair[0].metric_name == null &&
        # The two metrics: sums over 15 minutes, in the Peekaboo namespace, with no dimension.
        toset([for q in pair[0].metric_query : [for m in q.metric : {
          name = m.metric_name, namespace = m.namespace, period = m.period, stat = m.stat, dims = length(coalesce(m.dimensions, {}))
          }][0] if length(q.metric) > 0]) == toset([
          { name = "Checks", namespace = "Peekaboo", period = 900, stat = "Sum", dims = 0 },
          { name = pair[1], namespace = "Peekaboo", period = 900, stat = "Sum", dims = 0 },
        ]) &&
        length([for q in pair[0].metric_query : q if q.return_data == true]) == 1
      )
    ])
    error_message = "[R6] The Changes alarm must fire above 20% and the Failures alarm above 30%, each from the 15-minute sums of Checks and of its own metric, with missing data counted as fine."
  }

  # The returned expression divides the metric by Checks, and only when Checks is 20 or more.
  assert {
    condition = alltrue([
      for pair in [
        [aws_cloudwatch_metric_alarm.check_rate["changed"], "ChecksChanged"],
        [aws_cloudwatch_metric_alarm.check_rate["failed"], "ChecksFailed"],
        ] : alltrue([
          for expression in [for q in pair[0].metric_query : replace(q.expression, " ", "") if q.return_data == true] : (
            strcontains(expression, "${one([for q in pair[0].metric_query : q.id if length(q.metric) > 0 && q.metric[0].metric_name == "Checks"])}>=20") &&
            strcontains(expression, "${one([for q in pair[0].metric_query : q.id if length(q.metric) > 0 && q.metric[0].metric_name == pair[1]])}/${one([for q in pair[0].metric_query : q.id if length(q.metric) > 0 && q.metric[0].metric_name == "Checks"])}")
          )
      ])
    ])
    error_message = "[R6] Each rate alarm's expression must divide its metric by Checks, and only when Checks >= 20 in the window."
  }
}

run "r7_topic_emails_alarm_email" {
  command = apply

  assert {
    condition = (
      aws_sns_topic_subscription.alarm_email.topic_arn == aws_sns_topic.alarms.arn &&
      aws_sns_topic_subscription.alarm_email.protocol == "email" &&
      aws_sns_topic_subscription.alarm_email.endpoint == "operator@example.test"
    )
    error_message = "[R7] The alarm topic must have an email subscription to alarm_email."
  }
}

run "r7_every_alarm_notifies_on_alarm_and_ok_and_is_quiet_without_tasks" {
  command = apply

  assert {
    condition = length(distinct([
      for a in concat(
        values(aws_cloudwatch_metric_alarm.oldest_job), values(aws_cloudwatch_metric_alarm.dead_letters),
        values(aws_cloudwatch_metric_alarm.check_rate),
        [aws_cloudwatch_metric_alarm.alert_unsent, aws_cloudwatch_metric_alarm.alert_set_aside,
        aws_cloudwatch_metric_alarm.scheduler_stopped],
      ) : a.alarm_name if startswith(a.alarm_name, "peekaboo-") && trimspace(coalesce(a.alarm_description, "")) != ""
    ])) == 11
    error_message = "[R7] There must be 11 alarms, each named peekaboo-..., with its own name and a description of what to look at."
  }

  assert {
    condition = alltrue([
      for a in concat(
        values(aws_cloudwatch_metric_alarm.oldest_job), values(aws_cloudwatch_metric_alarm.dead_letters),
        values(aws_cloudwatch_metric_alarm.check_rate),
        [aws_cloudwatch_metric_alarm.alert_unsent, aws_cloudwatch_metric_alarm.alert_set_aside,
        aws_cloudwatch_metric_alarm.scheduler_stopped],
      ) : toset(a.alarm_actions) == toset([aws_sns_topic.alarms.arn]) && toset(a.ok_actions) == toset([aws_sns_topic.alarms.arn])
    ])
    error_message = "[R7] Every alarm must notify the alarm topic on both ALARM and OK."
  }

  assert {
    condition = alltrue([
      for a in concat(
        values(aws_cloudwatch_metric_alarm.oldest_job), values(aws_cloudwatch_metric_alarm.dead_letters),
        values(aws_cloudwatch_metric_alarm.check_rate),
        [aws_cloudwatch_metric_alarm.alert_unsent, aws_cloudwatch_metric_alarm.alert_set_aside,
        aws_cloudwatch_metric_alarm.scheduler_stopped],
      ) : a.actions_enabled == false
    ])
    error_message = "[R7] Without services_desired_count (no tasks yet), no alarm may send an email."
  }
}

run "r7_alarms_notify_once_the_tasks_run" {
  command = apply

  variables {
    services_desired_count = 1
  }

  assert {
    condition = alltrue([
      for a in concat(
        values(aws_cloudwatch_metric_alarm.oldest_job), values(aws_cloudwatch_metric_alarm.dead_letters),
        values(aws_cloudwatch_metric_alarm.check_rate),
        [aws_cloudwatch_metric_alarm.alert_unsent, aws_cloudwatch_metric_alarm.alert_set_aside,
        aws_cloudwatch_metric_alarm.scheduler_stopped],
      ) : a.actions_enabled == true
    ])
    error_message = "[R7] With services_desired_count = 1 every alarm must send its emails."
  }
}

run "r7_alarm_email_must_be_an_address" {
  command = plan

  variables {
    alarm_email = "not an address"
  }

  expect_failures = [var.alarm_email]
}
