#!/bin/sh
# Runs when LocalStack is ready, and again after every restart, because queues are lost then.
# The first Check queue: 2 minutes before a job that was taken but not deleted comes back. After 4
# deliveries it moves to first-check-dead, which keeps it 14 days, the most SQS allows.
set -e
awslocal sqs create-queue --queue-name first-check-dead --attributes MessageRetentionPeriod=1209600
awslocal sqs create-queue --queue-name first-check --attributes '{
  "VisibilityTimeout": "120",
  "RedrivePolicy": "{\"deadLetterTargetArn\":\"arn:aws:sqs:us-east-1:000000000000:first-check-dead\",\"maxReceiveCount\":\"4\"}"
}'
