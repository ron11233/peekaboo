# The first-Check queue and its dead-letter queue, with the settings of
# localstack/init/ready.d/first-check-queue.sh. The API fills it; the first-check worker reads it.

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

# The queues of scheduled Checks, one for each reading method, with the settings of
# localstack/init/ready.d/plain-check-queue.sh and browser-check-queue.sh. The scheduler fills both.

resource "aws_sqs_queue" "plain_check_dead" {
  name                      = "peekaboo-plain-check-dead"
  message_retention_seconds = 1209600
}

resource "aws_sqs_queue" "plain_check" {
  name                       = "peekaboo-plain-check"
  visibility_timeout_seconds = 120
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.plain_check_dead.arn
    maxReceiveCount     = 4
  })
}

resource "aws_sqs_queue" "browser_check_dead" {
  name                      = "peekaboo-browser-check-dead"
  message_retention_seconds = 1209600
}

resource "aws_sqs_queue" "browser_check" {
  name                       = "peekaboo-browser-check"
  visibility_timeout_seconds = 120
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.browser_check_dead.arn
    maxReceiveCount     = 4
  })
}
