#!/bin/sh
# Runs when LocalStack is ready, and again after every restart, because queues are lost then.
# The plain-check queue: 2 minutes before a job that was taken but not deleted comes back.
set -e
awslocal sqs create-queue --queue-name plain-check --attributes VisibilityTimeout=120
