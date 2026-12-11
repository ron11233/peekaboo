// What ticket #34 changes in infra/env.sh: the operator's alarm_email. It runs a copy of the script in
// a temporary folder, with fake `terraform` and `aws` commands that record how they were called, so
// nothing reaches AWS and the operator's own infra/ files are never read.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../env.sh', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'peekaboo-env-sh-alarms-'));
after(() => rmSync(work, { recursive: true, force: true }));
let count = 0;

// Each fake appends one JSON line per call: the tool and its arguments.
const FAKE = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const [tool, args] = [process.argv[1].split('/').pop(), process.argv.slice(2)];
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ tool, args }) + '\\n');
if (tool === 'aws') process.stdout.write('123456789012\\n');
else process.stdout.write('fake terraform ok\\n');
`;

// A copy of infra/ with env.sh and backend.hcl, fakes on PATH, and `tfvars` as infra/env.auto.tfvars
// (null for none).
function setup(tfvars) {
  assert.ok(existsSync(SCRIPT), 'infra/env.sh is missing');
  const root = join(work, String(++count));
  const infra = join(root, 'infra');
  const bin = join(root, 'bin');
  mkdirSync(join(infra, 'env'), { recursive: true });
  mkdirSync(bin);
  copyFileSync(SCRIPT, join(infra, 'env.sh'));
  chmodSync(join(infra, 'env.sh'), 0o755);
  writeFileSync(join(infra, 'backend.hcl'), 'bucket = "peekaboo-tfstate-test"\nregion = "eu-north-1"\n');
  if (tfvars !== null) writeFileSync(join(infra, 'env.auto.tfvars'), tfvars);
  for (const tool of ['terraform', 'aws']) {
    writeFileSync(join(bin, tool), FAKE);
    chmodSync(join(bin, tool), 0o755);
  }
  const log = join(root, 'calls.log');
  writeFileSync(log, '');
  return { infra, bin, log };
}

function runScript(ctx, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TF_VAR_')));
  const result = spawnSync(join(ctx.infra, 'env.sh'), args, {
    cwd: work,
    env: { ...env, PATH: `${ctx.bin}:${process.env.PATH}`, FAKE_LOG: ctx.log },
    encoding: 'utf8',
    input: '',
    timeout: 30_000,
  });
  const calls = readFileSync(ctx.log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { status: result.status, output: `${result.stdout}${result.stderr}`, calls };
}

const show = (calls) => calls.map((c) => `${c.tool} ${c.args.join(' ')}`).join('\n  ');

test('[R8] env.sh up without infra/env.auto.tfvars asks for alarm_email too, before anything changes', () => {
  const ctx = setup(null);
  const { status, output, calls } = runScript(ctx, ['up']);
  assert.notEqual(status, 0);
  assert.match(output, /env\.auto\.tfvars/);
  assert.match(output, /alarm_email/);
  assert.match(output, /ses_from_address/);
  assert.deepEqual(calls.filter((c) => c.tool === 'terraform' && c.args.includes('apply')), [], show(calls));
});

test('[R8] env.sh down destroys without asking for alarm_email, so an infra/env.auto.tfvars from before #34 still works', () => {
  const ctx = setup('google_client_id = "test.apps.googleusercontent.com"\nses_from_address = "alerts@example.test"\n');
  const { status, output, calls } = runScript(ctx, ['down']);
  assert.equal(status, 0, `${output}\n  ${show(calls)}`);
  const destroy = calls.find((c) => c.tool === 'terraform' && c.args.includes('destroy'));
  assert.ok(destroy, show(calls));
  const args = destroy.args.join(' ');
  assert.match(args, /(^|\s)(-var[= ])?alarm_email=\S+@\S+\.\S+/, `destroy must give alarm_email an address: ${args}`);
  assert.ok(!destroy.args.includes('-auto-approve'), 'the "yes" prompt must be kept');
});
