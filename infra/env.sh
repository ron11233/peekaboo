#!/usr/bin/env bash
# Creates (up) or removes (down) the cloud environment in infra/env. See README, "Cloud environment".
# Uses the active AWS profile (AWS_PROFILE). Terraform asks for "yes" before changing anything.
#
# up: apply with no tasks, build and push the two images tagged with the git commit, run the
# migrations as a one-off task, apply with one task of the API and of each service, then print the
# API's address. It refuses uncommitted changes, so the images always match a commit. Running it again
# after a failure is safe.
set -euo pipefail
# Every resource is in eu-north-1, whatever region the profile names, if any.
export AWS_REGION=eu-north-1

usage() {
  echo "Usage: infra/env.sh up|down" >&2
  exit 2
}

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "${1:-}" in
  up | down) command="$1" ;;
  *) usage ;;
esac

if [ ! -f "$here/backend.hcl" ]; then
  echo "infra/backend.hcl is missing. Run the bootstrap first (README, \"Cloud environment\")." >&2
  exit 1
fi

account="$(aws sts get-caller-identity --query Account --output text)"
echo "AWS account: $account (profile: ${AWS_PROFILE:-default})"

tf() { terraform -chdir="$here/env" "$@"; }
tf init -input=false -backend-config="$here/backend.hcl"

# The operator's Google client ID, SES From address and alarm email. Without the file, Terraform takes
# TF_VAR_google_client_id, TF_VAR_ses_from_address and TF_VAR_alarm_email.
vars=()
if [ -f "$here/env.auto.tfvars" ]; then
  vars=(-var-file="$here/env.auto.tfvars")
fi

if [ "$command" = down ]; then
  # destroy needs a value for every variable; the image tag and the two addresses make no difference
  # to it.
  tf destroy ${vars[@]+"${vars[@]}"} -var api_image_tag=none -var ses_from_address=none@example.com \
    -var alarm_email=none@example.com
  exit 0
fi

if [ ${#vars[@]} -eq 0 ] && [ -z "${TF_VAR_google_client_id:-}" ]; then
  echo "infra/env.auto.tfvars is missing. Create it with the Google client ID of the extension, the" >&2
  echo "From address of Alert emails, at your SES domain, and your email address for the alarms:" >&2
  echo "  echo 'google_client_id = \"YOUR_CLIENT_ID.apps.googleusercontent.com\"' > infra/env.auto.tfvars" >&2
  echo "  echo 'ses_from_address = \"alerts@YOUR_DOMAIN\"' >> infra/env.auto.tfvars" >&2
  echo "  echo 'alarm_email = \"YOU@EXAMPLE.COM\"' >> infra/env.auto.tfvars" >&2
  exit 1
fi

repo="$(git -C "$here" rev-parse --show-toplevel)"
if [ -n "$(git -C "$repo" status --porcelain)" ]; then
  echo "There are uncommitted changes. Commit them first: the image is tagged with the commit." >&2
  git -C "$repo" status --short >&2
  exit 1
fi
tag="$(git -C "$repo" rev-parse HEAD)"

# 1. Everything, with no task yet and the alarms quiet. -input=false refuses a missing variable, such
# as alarm_email, before anything changes, rather than asking for it; Terraform still asks for "yes".
tf apply -input=false ${vars[@]+"${vars[@]}"} -var api_image_tag="$tag" -var api_desired_count=0 -var services_desired_count=0

# 2. The images, for the ARM64 tasks. The worker's repository, peekaboo-worker, is in the same
# registry (infra/env/registry.tf).
repository="$(tf output -raw ecr_repository_url)"
image="$repository:$tag"
worker_image="${repository%/*}/peekaboo-worker:$tag"
aws ecr get-login-password --region eu-north-1 | docker login --username AWS --password-stdin "${repository%%/*}"
docker build --platform linux/arm64 --target production -t "$image" "$repo/server"
docker push "$image"
docker build --platform linux/arm64 --target production -f "$repo/server/Dockerfile.worker" -t "$worker_image" "$repo/server"
docker push "$worker_image"

# 3. The migrations, in a one-off task. It needs a public IP to pull the image: there is no NAT.
cluster="$(tf output -raw ecs_cluster_name)"
network="awsvpcConfiguration={subnets=[$(tf output -raw migrate_subnet_ids)],securityGroups=[$(tf output -raw migrate_security_group_id)],assignPublicIp=ENABLED}"
echo "Running the migrations..."
task="$(aws ecs run-task --cluster "$cluster" --task-definition "$(tf output -raw migrate_task_definition)" \
  --launch-type FARGATE --network-configuration "$network" --query 'tasks[0].taskArn' --output text)"
aws ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"
exit_code="$(aws ecs describe-tasks --cluster "$cluster" --tasks "$task" \
  --query 'tasks[0].containers[0].exitCode' --output text)"
if [ "$exit_code" != 0 ]; then
  echo "The migrations failed (exit code: $exit_code). Nothing was started. Their logs:" >&2
  echo "  aws logs tail $(tf output -raw log_group_name) --log-stream-names ecs/migrate/${task##*/}" >&2
  exit 1
fi

# 4. The API, once it is healthy, and the five services, once they run.
tf apply -input=false ${vars[@]+"${vars[@]}"} -var api_image_tag="$tag" -var api_desired_count=1 -var services_desired_count=1

echo "The API is at: $(tf output -raw api_url)"
