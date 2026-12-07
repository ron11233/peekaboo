# The operator alarms (#34): 11 CloudWatch alarms that email alarm_email through one SNS topic, when
# they go into ALARM and when they are OK again.
#
#   SQS queues ─(AWS/SQS metrics)────────────────────────────┐
#   scheduler, Alert sender ─(EMF lines in their log groups)─┴─► metrics ─► alarms ─► SNS ─► email
#
# The scheduler prints SchedulerRuns, Checks, ChecksChanged and ChecksFailed after each run that claims
# its minute. The Alert sender prints OldestUnsentAlertSeconds after each round (at least every 30 s)
# and AlertsSetAside when it sets an Alert aside. They are in the Peekaboo namespace, with no dimension.

variable "alarm_email" {
  description = "Where the alarm emails go. Set it in infra/env.auto.tfvars, and confirm the subscription email AWS sends after up."
  type        = string

  validation {
    condition     = can(regex("^[^\\s<>@]+@[^\\s<>@]+\\.[^\\s<>@]+$", var.alarm_email))
    error_message = "Set alarm_email in infra/env.auto.tfvars to your email address, such as \"you@example.com\"."
  }
}

resource "aws_sns_topic" "alarms" {
  name = "peekaboo-alarms"
}

resource "aws_sns_topic_subscription" "alarm_email" {
  topic_arn = local.alarm_topic[0]
  protocol  = "email"
  endpoint  = var.alarm_email
}

locals {
  # The topic's ARN, built as services.tf builds the roles' ARNs: the mock tests give a new topic no
  # valid ARN, which the alarms refuse.
  alarm_topic = ["arn:aws:sns:${local.region}:${local.account}:${aws_sns_topic.alarms.name}"]
  # No email before the tasks run: the first apply of infra/env.sh up has none, and every alarm
  # would go off.
  alarms_on = var.services_desired_count > 0

  job_queues = {
    first-check   = aws_sqs_queue.first_check.name
    plain-check   = aws_sqs_queue.plain_check.name
    browser-check = aws_sqs_queue.browser_check.name
  }
  dead_letter_queues = {
    first-check   = aws_sqs_queue.first_check_dead.name
    plain-check   = aws_sqs_queue.plain_check_dead.name
    browser-check = aws_sqs_queue.browser_check_dead.name
  }

  # The workers that read each queue, for the descriptions.
  queue_worker = {
    first-check   = "first-check-worker"
    plain-check   = "plain-check-worker"
    browser-check = "browser-check-worker"
  }

  # The rate alarms: the metric divided by Checks, over 15 minutes, only with 20 Checks or more.
  rates = {
    changed = { metric = "ChecksChanged", threshold = 0.2, what = "found a Change" }
    failed  = { metric = "ChecksFailed", threshold = 0.3, what = "failed" }
  }
}

# Quiet queues stop reporting, so missing data on the queue metrics is fine.
resource "aws_cloudwatch_metric_alarm" "oldest_job" {
  for_each = local.job_queues

  alarm_name          = "peekaboo-${each.key}-oldest-job"
  alarm_description   = "A job has waited over 5 minutes on ${each.value}. Read the logs of /ecs/peekaboo-${local.queue_worker[each.key]}."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  dimensions          = { QueueName = each.value }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 300
  treat_missing_data  = "notBreaching"
  actions_enabled     = local.alarms_on
  alarm_actions       = local.alarm_topic
  ok_actions          = local.alarm_topic
}

# Stays in ALARM until the dead-letter queue is purged or its jobs expire (14 days).
resource "aws_cloudwatch_metric_alarm" "dead_letters" {
  for_each = local.dead_letter_queues

  alarm_name          = "peekaboo-${each.key}-dead-letters"
  alarm_description   = "A job failed 4 times and is in ${each.value}. Read the logs of /ecs/peekaboo-${local.queue_worker[each.key]}, look at the jobs, then purge ${each.value} (README)."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = each.value }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  actions_enabled     = local.alarms_on
  alarm_actions       = local.alarm_topic
  ok_actions          = local.alarm_topic
}

# The sender prints at least every 30 s, so no data means it is not running.
resource "aws_cloudwatch_metric_alarm" "alert_unsent" {
  alarm_name          = "peekaboo-alert-unsent"
  alarm_description   = "An Alert has waited unsent over 10 minutes, sending is paused, or the Alert sender is not running. Read the logs of /ecs/peekaboo-alert-sender."
  namespace           = "Peekaboo"
  metric_name         = "OldestUnsentAlertSeconds"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  comparison_operator = "GreaterThanThreshold"
  threshold           = 600
  treat_missing_data  = "breaching"
  actions_enabled     = local.alarms_on
  alarm_actions       = local.alarm_topic
  ok_actions          = local.alarm_topic
}

# An event, not a count: it clears itself after 5 minutes.
resource "aws_cloudwatch_metric_alarm" "alert_set_aside" {
  alarm_name          = "peekaboo-alert-set-aside"
  alarm_description   = "An Alert failed its last attempt and was set aside. Read the logs of /ecs/peekaboo-alert-sender for its error."
  namespace           = "Peekaboo"
  metric_name         = "AlertsSetAside"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  actions_enabled     = local.alarms_on
  alarm_actions       = local.alarm_topic
  ok_actions          = local.alarm_topic
}

# A stopped scheduler prints nothing, so missing data is a breach.
resource "aws_cloudwatch_metric_alarm" "scheduler_stopped" {
  alarm_name          = "peekaboo-scheduler-stopped"
  alarm_description   = "The scheduler has not run for 5 minutes. Read the logs of /ecs/peekaboo-scheduler."
  namespace           = "Peekaboo"
  metric_name         = "SchedulerRuns"
  statistic           = "Sum"
  period              = 60
  evaluation_periods  = 5
  datapoints_to_alarm = 5
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "breaching"
  actions_enabled     = local.alarms_on
  alarm_actions       = local.alarm_topic
  ok_actions          = local.alarm_topic
}

# Too many Changes may mean that websites show a different page; too many failures, that Checks
# cannot read them. Missing data (no Checks) is fine.
resource "aws_cloudwatch_metric_alarm" "check_rate" {
  for_each = local.rates

  alarm_name          = "peekaboo-checks-${each.key}"
  alarm_description   = "Over ${each.value.threshold * 100}% of at least 20 Checks ${each.value.what} in 15 minutes. Read the logs of /ecs/peekaboo-plain-check-worker and /ecs/peekaboo-browser-check-worker."
  comparison_operator = "GreaterThanThreshold"
  threshold           = each.value.threshold
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"
  actions_enabled     = local.alarms_on
  alarm_actions       = local.alarm_topic
  ok_actions          = local.alarm_topic

  dynamic "metric_query" {
    for_each = { checks = "Checks", part = each.value.metric }
    content {
      id = metric_query.key
      metric {
        namespace   = "Peekaboo"
        metric_name = metric_query.value
        period      = 900
        stat        = "Sum"
      }
    }
  }

  metric_query {
    id          = "rate"
    expression  = "IF(checks >= 20, part / checks, 0)"
    label       = "Share of Checks that ${each.value.what}"
    return_data = true
  }
}
