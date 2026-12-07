#!/bin/sh
# Runs when LocalStack is ready, and again after every restart, because identities are lost then.
# Verifies the From address of local development and tests in SES, so that SendEmail accepts it.
# LocalStack keeps the emails instead of sending them: see GET /_aws/ses.
set -e
awslocal ses verify-email-identity --email-address alerts@peekaboo.test --region us-east-1
