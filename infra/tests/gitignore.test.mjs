// Ticket #31: no state file, provider download or per-operator backend setting is committed,
// while the provider lock files are. Asks git itself which paths it ignores.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

// --no-index: answer from the ignore rules, whether or not the path is tracked or exists.
const ignored = (path) => spawnSync('git', ['check-ignore', '-q', '--no-index', path], { cwd: ROOT }).status === 0;

test('[R14] git ignores Terraform state, provider downloads and infra/backend.hcl, but not the lock files or code', () => {
  for (const path of [
    'infra/backend.hcl',
    'infra/env/.terraform/providers/x',
    'infra/bootstrap/.terraform/providers/x',
    'infra/bootstrap/terraform.tfstate',
    'infra/bootstrap/terraform.tfstate.backup',
    'infra/env/terraform.tfstate',
    'infra/env/errored.tfstate',
  ]) {
    assert.ok(ignored(path), `${path} is not ignored`);
  }
  // Paired: the rules must not catch what has to be committed.
  for (const path of [
    'infra/env/.terraform.lock.hcl',
    'infra/bootstrap/.terraform.lock.hcl',
    'infra/env/main.tf',
    'infra/env.sh',
  ]) {
    assert.ok(!ignored(path), `${path} is ignored`);
  }
});

// Ticket #32: the operator's Google client ID stays out of git, while the Terraform test values,
// which are not secret, are committed.
test('[R18] git ignores infra/env.auto.tfvars, but not the test variables of infra/env', () => {
  assert.ok(ignored('infra/env.auto.tfvars'), 'infra/env.auto.tfvars is not ignored');
  assert.ok(!ignored('infra/env/tests/terraform.tfvars'), 'infra/env/tests/terraform.tfvars is ignored');
});
