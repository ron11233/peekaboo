#!/usr/bin/env bash
# Creates (up) or removes (down) the cloud base in infra/env. See README, "Cloud environment".
# Uses the active AWS profile (AWS_PROFILE). Terraform asks for "yes" before changing anything.
set -euo pipefail

usage() {
  echo "Usage: infra/env.sh up|down" >&2
  exit 2
}

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "${1:-}" in
  up) action=apply ;;
  down) action=destroy ;;
  *) usage ;;
esac

if [ ! -f "$here/backend.hcl" ]; then
  echo "infra/backend.hcl is missing. Run the bootstrap first (README, \"Cloud environment\")." >&2
  exit 1
fi

account="$(aws sts get-caller-identity --query Account --output text)"
echo "AWS account: $account (profile: ${AWS_PROFILE:-default})"

terraform -chdir="$here/env" init -input=false -backend-config="$here/backend.hcl"
terraform -chdir="$here/env" "$action"
