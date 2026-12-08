# Worker scaling (#35): each of the three workers runs between 1 task and its maximum, set by the
# jobs waiting in its own queue. Application Auto Scaling changes the ECS service's desired count.
#
#   queue ─(ApproximateNumberOfMessagesVisible, maximum over 1 minute)─┬─► scale-out alarm ─► add steps
#                                                                       └─► scale-in alarm  ─► remove 1
#
# The scaling alarms send no email: scaling shows only in the AWS console. Application Auto Scaling
# creates its own service-linked role on first use. The scheduler, the Alert sender and the API do
# not scale.

variable "worker_scaling" {
  description = "For each worker: its most tasks, and how many tasks to add at how many jobs waiting in its queue (in rising order)."
  type = map(object({
    max = number
    add = list(object({ waiting = number, tasks = number }))
    # Seconds after adding tasks before adding again.
    scale_out_cooldown = optional(number, 60)
    # Minutes in a row with no job waiting before removing a task.
    scale_in_minutes = optional(number, 5)
    # Seconds after removing a task before removing another.
    scale_in_cooldown = optional(number, 300)
  }))
  default = {
    plain-check-worker = {
      max = 10
      add = [{ waiting = 10, tasks = 1 }, { waiting = 50, tasks = 2 }, { waiting = 200, tasks = 4 }]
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

  validation {
    condition = (
      toset(keys(var.worker_scaling)) == toset(["plain-check-worker", "browser-check-worker", "first-check-worker"]) &&
      alltrue([for w in values(var.worker_scaling) : (
        w.max >= 1 && length(w.add) > 0 && w.add[0].waiting >= 1 &&
        alltrue([for i, step in w.add : step.tasks >= 1 && (i == 0 || step.waiting > w.add[i - 1].waiting)])
      )])
    )
    error_message = "worker_scaling must have plain-check-worker, browser-check-worker and first-check-worker, each with max of at least 1 and at least one step, its waiting from 1 up and rising, its tasks at least 1."
  }
}

locals {
  worker_queue = {
    plain-check-worker   = aws_sqs_queue.plain_check.name
    browser-check-worker = aws_sqs_queue.browser_check.name
    first-check-worker   = aws_sqs_queue.first_check.name
  }
}

# No task at all until infra/env.sh up has run the migrations (services_desired_count = 0).
resource "aws_appautoscaling_target" "worker" {
  for_each = var.worker_scaling

  service_namespace  = "ecs"
  scalable_dimension = "ecs:service:DesiredCount"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.service[each.key].name}"
  min_capacity       = var.services_desired_count > 0 ? 1 : 0
  max_capacity       = var.services_desired_count > 0 ? each.value.max : 0
}

# The step bounds are relative to the alarm's threshold, the first step's jobs waiting.
resource "aws_appautoscaling_policy" "scale_out" {
  for_each = var.worker_scaling

  name               = "peekaboo-${each.key}-scale-out"
  policy_type        = "StepScaling"
  service_namespace  = aws_appautoscaling_target.worker[each.key].service_namespace
  scalable_dimension = aws_appautoscaling_target.worker[each.key].scalable_dimension
  resource_id        = aws_appautoscaling_target.worker[each.key].resource_id

  step_scaling_policy_configuration {
    adjustment_type         = "ChangeInCapacity"
    cooldown                = each.value.scale_out_cooldown
    metric_aggregation_type = "Maximum"

    dynamic "step_adjustment" {
      for_each = each.value.add
      iterator = step

      content {
        metric_interval_lower_bound = step.value.waiting - each.value.add[0].waiting
        metric_interval_upper_bound = step.key + 1 < length(each.value.add) ? each.value.add[step.key + 1].waiting - each.value.add[0].waiting : null
        scaling_adjustment          = step.value.tasks
      }
    }
  }
}

resource "aws_appautoscaling_policy" "scale_in" {
  for_each = var.worker_scaling

  name               = "peekaboo-${each.key}-scale-in"
  policy_type        = "StepScaling"
  service_namespace  = aws_appautoscaling_target.worker[each.key].service_namespace
  scalable_dimension = aws_appautoscaling_target.worker[each.key].scalable_dimension
  resource_id        = aws_appautoscaling_target.worker[each.key].resource_id

  step_scaling_policy_configuration {
    adjustment_type         = "ChangeInCapacity"
    cooldown                = each.value.scale_in_cooldown
    metric_aggregation_type = "Maximum"

    step_adjustment {
      metric_interval_upper_bound = 0
      scaling_adjustment          = -1
    }
  }
}

# Missing data is fine: a quiet queue can stop reporting.
resource "aws_cloudwatch_metric_alarm" "scale_out" {
  for_each = var.worker_scaling

  alarm_name          = "peekaboo-${each.key}-scale-out"
  alarm_description   = "Jobs are waiting on ${local.worker_queue[each.key]}: adds ${each.key} tasks."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = local.worker_queue[each.key] }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = each.value.add[0].waiting
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_appautoscaling_policy.scale_out[each.key].arn]
}

# Missing data counts as nothing waiting; the minimum keeps one task anyway.
resource "aws_cloudwatch_metric_alarm" "scale_in" {
  for_each = var.worker_scaling

  alarm_name          = "peekaboo-${each.key}-scale-in"
  alarm_description   = "No job has waited on ${local.worker_queue[each.key]} for ${each.value.scale_in_minutes} minutes: removes a ${each.key} task."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = local.worker_queue[each.key] }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = each.value.scale_in_minutes
  comparison_operator = "LessThanOrEqualToThreshold"
  threshold           = 0
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_appautoscaling_policy.scale_in[each.key].arn]
}
