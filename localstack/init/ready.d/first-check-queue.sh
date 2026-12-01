#!/bin/sh
# Runs when LocalStack is ready, and again after every restart, because queues are lost then.
# The first Check queue: 2 minutes before a job that was taken but not deleted comes back.
set -e
awslocal sqs create-queue --queue-name first-check --attributes VisibilityTimeout=120
