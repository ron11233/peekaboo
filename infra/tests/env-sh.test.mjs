// infra/env.sh of ticket #31. It runs on a copy of the script in a temporary folder, with fake
// `terraform` and `aws` commands that record how they were called, so nothing reaches AWS and
// the operator's own infra/backend.hcl is never read or changed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../env.sh', import.meta.url));
const ACCOUNT = '123456789012';
const work = mkdtempSync(join(tmpdir(), 'peekaboo-env-sh-'));
after(() => rmSync(work, { recursive: true, force: true }));

let count = 0;

// A fresh copy of infra/ with env.sh, optionally backend.hcl, and fake tools on PATH.
// `failTerraform` makes the fake terraform fail on that subcommand; `failAws` makes aws fail.
function setup({ backend = true, failTerraform = '', failAws = false } = {}) {
  assert.ok(existsSync(SCRIPT), 'infra/env.sh is missing');
  const root = join(work, String(++count));
  const infra = join(root, 'infra');
  const bin = join(root, 'bin');
  mkdirSync(join(infra, 'env'), { recursive: true });
  mkdirSync(bin);
  copyFileSync(SCRIPT, join(infra, 'env.sh'));
  chmodSync(join(infra, 'env.sh'), 0o755);
  if (backend) writeFileSync(join(infra, 'backend.hcl'), 'bucket = "peekaboo-tfstate-test"\nregion = "us-east-1"\n');
  const log = join(root, 'calls.log');
  writeFileSync(log, '');
  writeFileSync(
    join(bin, 'terraform'),
    `#!/usr/bin/env bash
# Record the folder Terraform works in, whether given by -chdir or by the current folder.
dir="$PWD"
for a in "$@"; do case "$a" in -chdir=*) dir="\${a#-chdir=}" ;; esac; done
dir="$(cd "$dir" && pwd -P)"
printf 'terraform' >> "${log}"; printf ' %s' "$@" >> "${log}"; printf ' @dir=%s\\n' "$dir" >> "${log}"
for a in "$@"; do
  if [ -n "${failTerraform}" ] && [ "$a" = "${failTerraform}" ]; then
    echo "Error: fake terraform ${failTerraform} failed" >&2; exit 1
  fi
done
echo "fake terraform ok"
`,
  );
  writeFileSync(
    join(bin, 'aws'),
    `#!/usr/bin/env bash
printf 'aws' >> "${log}"; printf ' %s' "$@" >> "${log}"; printf '\\n' >> "${log}"
${failAws ? 'echo "Error: the SSO session has expired" >&2; exit 255' : `echo "${ACCOUNT}"`}
`,
  );
  chmodSync(join(bin, 'terraform'), 0o755);
  chmodSync(join(bin, 'aws'), 0o755);
  return { infra, bin, log };
}

function runScript(ctx, args) {
  const result = spawnSync(join(ctx.infra, 'env.sh'), args, {
    // Run from elsewhere: the script must find its files from its own location.
    cwd: work,
    env: { ...process.env, PATH: `${ctx.bin}:${process.env.PATH}` },
    encoding: 'utf8',
    input: '',
    timeout: 30_000,
  });
  const calls = readFileSync(ctx.log, 'utf8').split('\n').filter(Boolean);
  return { status: result.status, output: `${result.stdout}${result.stderr}`, calls };
}

const envDir = (ctx) => realpathSync(join(ctx.infra, 'env'));
const terraformCalls = (calls, sub) => calls.filter((c) => c.startsWith('terraform') && c.split(' ').includes(sub));

for (const [name, args] of [
  ['no argument', []],
  ['an unknown argument', ['sideways']],
]) {
  test(`[R11] env.sh with ${name} prints its usage, exits non-zero and runs nothing`, () => {
    const ctx = setup();
    const { status, output, calls } = runScript(ctx, args);
    assert.notEqual(status, 0);
    assert.match(output, /usage/i);
    assert.match(output, /up/);
    assert.match(output, /down/);
    assert.deepEqual(calls, []);
  });
}

test('[R11] env.sh refuses to run without infra/backend.hcl and says to run bootstrap first', () => {
  const ctx = setup({ backend: false });
  const { status, output, calls } = runScript(ctx, ['up']);
  assert.notEqual(status, 0);
  assert.match(output, /backend\.hcl/);
  assert.match(output, /bootstrap/i);
  assert.deepEqual(calls, []);
});

test('[R1][R11] env.sh up shows the AWS account, then initialises with backend.hcl and applies with the "yes" prompt kept', () => {
  const ctx = setup();
  const { status, output, calls } = runScript(ctx, ['up']);
  assert.equal(status, 0, output);
  assert.match(output, new RegExp(ACCOUNT));

  const account = calls.findIndex((c) => c.startsWith('aws') && c.includes('sts') && c.includes('get-caller-identity'));
  const init = calls.findIndex((c) => terraformCalls([c], 'init').length > 0);
  const apply = calls.findIndex((c) => terraformCalls([c], 'apply').length > 0);
  assert.ok(account >= 0, `aws sts get-caller-identity was not called: ${calls.join(' | ')}`);
  assert.ok(init > account, `terraform init must run after the account is shown: ${calls.join(' | ')}`);
  assert.ok(apply > init, `terraform apply must run after init: ${calls.join(' | ')}`);

  assert.match(calls[init], /-backend-config=\S*backend\.hcl/);
  assert.ok(calls[init].endsWith(`@dir=${envDir(ctx)}`), calls[init]);
  assert.ok(calls[apply].endsWith(`@dir=${envDir(ctx)}`), calls[apply]);
  assert.doesNotMatch(calls[apply], /-auto-approve/);
  assert.equal(terraformCalls(calls, 'destroy').length, 0);
});

test('[R2][R11] env.sh down shows the AWS account, then initialises and destroys with the "yes" prompt kept', () => {
  const ctx = setup();
  const { status, output, calls } = runScript(ctx, ['down']);
  assert.equal(status, 0, output);
  assert.match(output, new RegExp(ACCOUNT));

  const account = calls.findIndex((c) => c.startsWith('aws') && c.includes('get-caller-identity'));
  const init = calls.findIndex((c) => terraformCalls([c], 'init').length > 0);
  const destroy = calls.findIndex((c) => terraformCalls([c], 'destroy').length > 0);
  assert.ok(account >= 0 && init > account && destroy > init, calls.join(' | '));
  assert.match(calls[init], /-backend-config=\S*backend\.hcl/);
  assert.ok(calls[init].endsWith(`@dir=${envDir(ctx)}`), calls[init]);
  assert.ok(calls[destroy].endsWith(`@dir=${envDir(ctx)}`), calls[destroy]);
  assert.doesNotMatch(calls[destroy], /-auto-approve/);
  assert.equal(terraformCalls(calls, 'apply').length, 0);
});

test('[R11] env.sh stops at the first Terraform error, shows its message and exits non-zero', () => {
  const ctx = setup({ failTerraform: 'init' });
  const { status, output, calls } = runScript(ctx, ['up']);
  assert.notEqual(status, 0);
  assert.match(output, /fake terraform init failed/);
  assert.equal(terraformCalls(calls, 'init').length, 1);
  assert.equal(terraformCalls(calls, 'apply').length, 0);
});

test('[R11] env.sh changes nothing when the AWS sign-in fails', () => {
  const ctx = setup({ failAws: true });
  const { status, output, calls } = runScript(ctx, ['up']);
  assert.notEqual(status, 0);
  assert.match(output, /SSO session has expired/);
  assert.ok(calls.some((c) => c.startsWith('aws')), calls.join(' | '));
  assert.equal(calls.filter((c) => c.startsWith('terraform')).length, 0);
});
