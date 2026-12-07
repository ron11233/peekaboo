# The first-Check queue and its dead-letter queue, with the settings of
# localstack/init/ready.d/first-check-queue.sh. Nothing reads them until the workers arrive (#33).

resource "aws_sqs_queue" "first_check_dead" {
  name                      = "peekaboo-first-check-dead"
  message_retention_seconds = 1209600
}

resource "aws_sqs_queue" "first_check" {
  name                       = "peekaboo-first-check"
  visibility_timeout_seconds = 120
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.first_check_dead.arn
    maxReceiveCount     = 4
  })
}
