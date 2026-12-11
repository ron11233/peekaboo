#!/usr/bin/env bash
# The load test on the deployed environment (ticket #37). See README, "Load test on AWS".
# Uses the active AWS profile (AWS_PROFILE), in eu-north-1. Terraform asks for "yes" before changing
# anything.
#
#   start      apply with load_test=true: the public load shop. Then checks from this machine that
#              http://shop-001.<shop-ip-with-dashes>.sslip.io:8080/item/1 loads.
#   seed       the seed task: 10,000 Active Watches on shop-NNN.<shop-ip-with-dashes>.sslip.io.
#   report     about an hour later: the report task (the database), then the queues, the scaling and
#              the workers, and PASS or FAIL. Also saved in infra/.load-test/.
#   stop       apply with load_test=false. Safe to run twice.
#   leftovers  after infra/env.sh down: lists any peekaboo ECS cluster, RDS instance or SQS queue left.
#
# start, seed, report and stop need the environment up (infra/env.sh up). The seed time and the
# shop's IP are kept in infra/.load-test/state, which git ignores.
set -euo pipefail

usage() {
  echo "Usage: infra/load-test.sh start|seed|report|stop|leftovers" >&2
  exit 2
}

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "${1:-}" in
  start | seed | report | stop | leftovers) command="$1" ;;
  *) usage ;;
esac

# The run is judged from this long after the seed. The database thresholds are in
# server/src/load-test/report.ts; on top of them, PASS needs no dead-letter job.
warm_up_seconds=900
cluster=peekaboo
shop_service=peekaboo-load-shop
queues=(first-check plain-check browser-check)
workers=(plain-check-worker browser-check-worker first-check-worker)
state_dir="$here/.load-test"
state="$state_dir/state"

# No pager: the output goes to this script.
export AWS_PAGER=""
aws_() { aws --region eu-north-1 "$@"; }
now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }
# Unix seconds as a UTC time, with BSD (macOS) or GNU date.
iso() { date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }

if [ "$command" = leftovers ]; then
  clusters="$(aws_ ecs list-clusters --query "clusterArns[?contains(@, 'peekaboo')]" --output text)"
  dbs="$(aws_ rds describe-db-instances \
    --query "DBInstances[?contains(DBInstanceIdentifier, 'peekaboo')].DBInstanceIdentifier" --output text)"
  queue_urls="$(aws_ sqs list-queues --queue-name-prefix peekaboo --query 'QueueUrls' --output text)"
  checked="$(now_iso)"
  # --output text prints a list on one line, separated by tabs, and nothing as "None".
  left="$(printf '%s\n%s\n%s\n' "$clusters" "$dbs" "$queue_urls" | tr '\t' '\n' | grep -v -x -e '' -e None || true)"
  if [ -n "$left" ]; then
    echo "Left over at $checked:" >&2
    printf '  %s\n' $left >&2
    exit 1
  fi
  echo "Nothing left at $checked: no peekaboo ECS cluster, RDS instance or SQS queue in eu-north-1."
  exit 0
fi

if [ ! -f "$here/backend.hcl" ]; then
  echo "infra/backend.hcl is missing. Run the bootstrap first (README, \"Cloud environment\")." >&2
  exit 1
fi

# An apply while the environment is down would create all of it.
running="$(aws_ ecs describe-services --cluster "$cluster" --services peekaboo-api \
  --query 'services[0].runningCount' --output text || true)"
if ! [[ "$running" =~ ^[1-9][0-9]*$ ]]; then
  echo "The environment is not up: the API service peekaboo-api runs no task. Run infra/env.sh up first." >&2
  exit 1
fi

tf() { terraform -chdir="$here/env" "$@"; }
tf init -input=false -backend-config="$here/backend.hcl" >/dev/null

vars=()
if [ -f "$here/env.auto.tfvars" ]; then
  vars=(-var-file="$here/env.auto.tfvars")
fi

# As the last apply of `up`, with the image that runs now, and the load test on or off.
apply() {
  local tag
  if ! tag="$(tf output -raw api_image_tag)"; then
    echo "The environment has no api_image_tag output yet: run infra/env.sh up once with this version." >&2
    exit 1
  fi
  tf apply -input=false ${vars[@]+"${vars[@]}"} -var api_image_tag="$tag" -var api_desired_count=1 \
    -var services_desired_count=1 -var load_test="$1"
}

# Sets ip and domain from the load shop's running task, or returns 1.
find_shop() {
  local task eni
  task="$(aws_ ecs list-tasks --cluster "$cluster" --service-name "$shop_service" --desired-status RUNNING \
    --query 'taskArns[0]' --output text 2>/dev/null || true)"
  [[ "$task" == arn:* ]] || return 1
  eni="$(aws_ ecs describe-tasks --cluster "$cluster" --tasks "$task" \
    --query "tasks[0].attachments[0].details[?name=='networkInterfaceId'].value | [0]" --output text)" || return 1
  ip="$(aws_ ec2 describe-network-interfaces --network-interface-ids "$eni" \
    --query 'NetworkInterfaces[0].Association.PublicIp' --output text)" || return 1
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
  domain="${ip//./-}.sslip.io"
}

# Runs a one-off task of the load test in the app security group, waits for it, prints its log and
# keeps it in task_log. Stops the script if the task fails.
run_task() {
  local container="$1" family="$2" overrides="$3" network task code
  network="awsvpcConfiguration={subnets=[$(tf output -raw migrate_subnet_ids)],securityGroups=[$(tf output -raw migrate_security_group_id)],assignPublicIp=ENABLED}"
  task="$(aws_ ecs run-task --cluster "$cluster" --task-definition "$family" --launch-type FARGATE \
    --network-configuration "$network" --overrides "$overrides" --query 'tasks[0].taskArn' --output text)"
  if [[ "$task" != arn:* ]]; then
    echo "The $container task did not start." >&2
    exit 1
  fi
  echo "Running $container (${task##*/}) and waiting for it to stop..."
  aws_ ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"
  code="$(aws_ ecs describe-tasks --cluster "$cluster" --tasks "$task" \
    --query 'tasks[0].containers[0].exitCode' --output text)"
  task_log="$(aws_ logs get-log-events --log-group-name "$(tf output -raw load_test_log_group_name)" \
    --log-stream-name "ecs/$container/${task##*/}" --start-from-head --query 'events[].[message]' --output text || true)"
  printf '%s\n' "$task_log"
  if [ "$code" != 0 ]; then
    echo "The $container task failed (exit code: $code)." >&2
    exit 1
  fi
}

case "$command" in
  start)
    apply true
    if ! find_shop; then
      echo "The load shop has no running task with a public IP. See its events:" >&2
      echo "  aws ecs describe-services --region eu-north-1 --cluster $cluster --services $shop_service" >&2
      exit 1
    fi
    url="http://shop-001.$domain:8080/item/1"
    if ! curl -fsS --max-time 10 -o /dev/null "$url"; then
      echo "The load shop does not load at $url. Check that sslip.io answers (dig +short shop-001.$domain" >&2
      echo "must print $ip) and that the shop's task runs. Nothing is seeded." >&2
      exit 1
    fi
    echo "The load shop loads at $url. Next: infra/load-test.sh seed"
    ;;

  seed)
    if ! find_shop; then
      echo "The load shop is not running: run infra/load-test.sh start first." >&2
      exit 1
    fi
    seeded="$(date -u +%s)"
    run_task load-test-seed "$(tf output -raw load_test_seed_task_definition)" \
      "{\"containerOverrides\":[{\"name\":\"load-test-seed\",\"environment\":[{\"name\":\"LOAD_SHOP_DOMAIN\",\"value\":\"$domain\"}]}]}"
    mkdir -p "$state_dir"
    printf 'seeded=%s\nshop_ip=%s\n' "$seeded" "$ip" >"$state"
    echo "Seeded at $(iso "$seeded"). Run infra/load-test.sh report after $(iso $((seeded + 3600)));"
    echo "it judges from $(iso $((seeded + warm_up_seconds)))."
    ;;

  report)
    if [ ! -f "$state" ]; then
      echo "No seed is recorded: run infra/load-test.sh seed first." >&2
      exit 1
    fi
    seeded="$(sed -n 's/^seeded=//p' "$state")"
    seed_ip="$(sed -n 's/^shop_ip=//p' "$state")"
    judge_from="$(iso $((seeded + warm_up_seconds)))"
    if [ "$(date -u +%s)" -lt $((seeded + warm_up_seconds)) ]; then
      echo "Too early: the run is judged from $judge_from. Run the report after that, best about an hour after the seed." >&2
      exit 1
    fi

    report() {
      local start end n dead=0 database=FAIL
      start="$(iso "$seeded")"
      echo "Load test report: seeded at $start, judged from $judge_from."
      if ! find_shop; then
        echo "Warning: the load shop runs no task now (at the seed: $seed_ip)."
      elif [ "$ip" != "$seed_ip" ]; then
        echo "Warning: the load shop's IP changed since the seed, from $seed_ip to $ip: every Check after the"
        echo "change failed. Seed again, then wait before the report."
      fi
      echo

      run_task load-test-report "$(tf output -raw load_test_report_task_definition)" \
        "{\"containerOverrides\":[{\"name\":\"load-test-report\",\"command\":[\"node\",\"dist/load-test-report.js\",\"--judge-from\",\"$judge_from\"]}]}"
      if grep -qx 'Database verdict: PASS' <<<"$task_log"; then database=PASS; fi
      end="$(now_iso)"

      # From CloudWatch, which SQS reports to every minute.
      metric() {
        aws_ cloudwatch get-metric-statistics --namespace AWS/SQS --metric-name "$2" \
          --dimensions "Name=QueueName,Value=$1" --start-time "$3" --end-time "$end" --period 60 \
          --statistics Maximum --query "$4" --output text
      }
      for queue in "${queues[@]}"; do
        echo
        echo "Jobs waiting on peekaboo-$queue, most in each minute:"
        metric "peekaboo-$queue" ApproximateNumberOfMessagesVisible "$start" \
          'sort_by(Datapoints, &Timestamp)[].[Timestamp, Maximum]' | sed 's/^/  /'
        echo
        echo "Oldest job on peekaboo-$queue, its age in seconds, most in each minute:"
        metric "peekaboo-$queue" ApproximateAgeOfOldestMessage "$start" \
          'sort_by(Datapoints, &Timestamp)[].[Timestamp, Maximum]' | sed 's/^/  /'
      done

      # The worker counts that scaling set, oldest first. They may include earlier runs.
      for worker in "${workers[@]}"; do
        echo
        echo "Scaling of peekaboo-$worker (time, status, what it did), oldest first:"
        aws_ application-autoscaling describe-scaling-activities --service-namespace ecs \
          --resource-id "service/$cluster/peekaboo-$worker" \
          --query 'reverse(ScalingActivities)[].[StartTime, StatusCode, Description]' --output text | sed 's/^/  /'
      done
      echo
      echo "Tasks of each worker now (service, running, desired):"
      aws_ ecs describe-services --cluster "$cluster" --services "${workers[@]/#/peekaboo-}" \
        --query 'services[].[serviceName, runningCount, desiredCount]' --output text | sed 's/^/  /'

      echo
      echo "Dead-letter jobs, most at once from $judge_from:"
      for queue in "${queues[@]}"; do
        n="$(metric "peekaboo-$queue-dead" ApproximateNumberOfMessagesVisible "$judge_from" 'max(Datapoints[].Maximum)')"
        [ "$n" = None ] && n=0
        n="${n%.*}"
        echo "  peekaboo-$queue-dead: $n"
        dead=$((dead + n))
      done

      echo
      echo "Database: $database. Dead-letter jobs: $dead."
      if [ "$database" = PASS ] && [ "$dead" -eq 0 ]; then
        echo "Overall: PASS"
      else
        echo "Overall: FAIL"
      fi
    }

    mkdir -p "$state_dir"
    out="$state_dir/report-$(date -u +%Y%m%dT%H%M%SZ).txt"
    echo "Saving everything below in infra/.load-test/${out##*/}"
    report 2>&1 | tee "$out"
    ;;

  stop)
    apply false
    echo "The load shop and the load-test tasks are removed. After infra/env.sh down, run infra/load-test.sh leftovers."
    ;;
esac
