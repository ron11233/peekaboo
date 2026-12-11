// The deploy steps that ticket #33 adds to infra/env.sh up: the worker image, the five services and
// the SES From address. Like env-sh-deploy.test.mjs, it runs a copy of the script inside a temporary
// git repository, with fake `terraform`, `aws` and `docker` commands that record how they were
// called. Nothing reaches AWS or Docker, and the operator's own infra/ files are never read.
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
import { isAbsolute, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../env.sh', import.meta.url));
const ACCOUNT = '123456789012';
const REGISTRY = `${ACCOUNT}.dkr.ecr.eu-north-1.amazonaws.com`;
const REPOSITORY = `${REGISTRY}/peekaboo-api`;
const WORKER_REPOSITORY = `${REGISTRY}/peekaboo-worker`;
const TASK_ARN = `arn:aws:ecs:eu-north-1:${ACCOUNT}:task/peekaboo/f00dfeed1234`;
const API_URL = 'https://abc123xyz.execute-api.eu-north-1.amazonaws.com';
const OUTPUTS = {
  api_url: API_URL,
  ecr_repository_url: REPOSITORY,
  worker_ecr_repository_url: WORKER_REPOSITORY,
  ecs_cluster_name: 'peekaboo',
  migrate_task_definition: 'peekaboo-migrate',
  migrate_subnet_ids: 'subnet-aaa111,subnet-bbb222',
  migrate_security_group_id: 'sg-app333',
  log_group_name: '/ecs/peekaboo-api',
};
const MISSING_VARIABLE = 'Error: No value for required variable "ses_from_address"';

const work = mkdtempSync(join(tmpdir(), 'peekaboo-env-sh-services-'));
after(() => rmSync(work, { recursive: true, force: true }));
let count = 0;

// Each fake appends one JSON line per call: the tool, its arguments, its folder and TF_VAR_ settings.
// `failDocker` lists words: a docker call whose arguments contain all of them fails.
// `failTerraform` names a subcommand that fails with the message of a missing variable.
const FAKE = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const [tool, args] = [process.argv[1].split('/').pop(), process.argv.slice(2)];
const config = JSON.parse(readFileSync(process.env.FAKE_CONFIG, 'utf8'));
const chdir = args.find((a) => a.startsWith('-chdir='));
let stdin = '';
try { stdin = args.includes('--password-stdin') ? readFileSync(0, 'utf8') : ''; } catch {}
const tfVars = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('TF_VAR_')));
appendFileSync(config.log, JSON.stringify({ tool, args, dir: chdir ? chdir.slice(7) : process.cwd(), tfVars, stdin }) + '\\n');
const has = (...words) => words.every((w) => args.includes(w));
const out = (text) => process.stdout.write(text + '\\n');
if (tool === 'aws') {
  if (has('sts', 'get-caller-identity')) out(config.account);
  else if (has('ecr', 'get-login-password')) out('fake-ecr-password');
  else if (has('ecs', 'run-task')) out(args.includes('--query') ? config.taskArn : JSON.stringify({ tasks: [{ taskArn: config.taskArn }], failures: [] }));
  else if (has('ecs', 'wait')) {}
  else if (has('ecs', 'describe-tasks')) out(args.includes('--query') ? String(config.exitCode) : JSON.stringify({ tasks: [{ taskArn: config.taskArn, lastStatus: 'STOPPED', containers: [{ name: 'migrate', exitCode: config.exitCode }] }] }));
  else { console.error('fake aws: unexpected call ' + args.join(' ')); process.exit(1); }
} else if (tool === 'terraform') {
  if (config.failTerraform && args.includes(config.failTerraform)) { console.error(config.missingVariable); process.exit(1); }
  if (has('output')) {
    const rest = args.filter((a) => !a.startsWith('-'));
    const name = rest[rest.indexOf('output') + 1];
    if (!name) out(JSON.stringify(Object.fromEntries(Object.entries(config.outputs).map(([k, v]) => [k, { value: v }]))));
    else if (!(name in config.outputs)) { console.error('Error: Output "' + name + '" not found'); process.exit(1); }
    else out(args.includes('-json') ? JSON.stringify(config.outputs[name]) : config.outputs[name]);
  } else out('fake terraform ok');
} else if (tool === 'docker') {
  if (config.failDocker.length && config.failDocker.every((w) => args.some((a) => a.includes(w)))) {
    console.error('fake docker ' + config.failDocker.join(' ') + ' failed'); process.exit(1);
  }
  out('fake docker ok');
}
`;

const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' },
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
};

// A committed copy of the repo layout that env.sh needs, with fakes on PATH.
// `tfvars` is the content of the git-ignored infra/env.auto.tfvars, or null for none.
const TFVARS = 'google_client_id = "test.apps.googleusercontent.com"\nses_from_address = "alerts@example.test"\n';
function setup({ tfvars = TFVARS, exitCode = 0, failDocker = [], failTerraform = '' } = {}) {
  assert.ok(existsSync(SCRIPT), 'infra/env.sh is missing');
  const root = join(work, String(++count));
  const infra = join(root, 'infra');
  const bin = join(root, '.bin');
  mkdirSync(join(infra, 'env'), { recursive: true });
  mkdirSync(join(root, 'server'));
  mkdirSync(bin);
  copyFileSync(SCRIPT, join(infra, 'env.sh'));
  chmodSync(join(infra, 'env.sh'), 0o755);
  writeFileSync(join(infra, 'env', 'main.tf'), '# stand-in\n');
  writeFileSync(join(root, 'server', 'Dockerfile'), 'FROM scratch\n');
  writeFileSync(join(root, 'server', 'Dockerfile.worker'), 'FROM scratch\n');
  writeFileSync(join(root, '.gitignore'), '.bin/\ncalls.log\nconfig.json\ninfra/backend.hcl\ninfra/env.auto.tfvars\n');
  writeFileSync(join(infra, 'backend.hcl'), 'bucket = "peekaboo-tfstate-test"\nregion = "eu-north-1"\n');
  if (tfvars !== null) writeFileSync(join(infra, 'env.auto.tfvars'), tfvars);
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'test');
  const log = join(root, 'calls.log');
  writeFileSync(log, '');
  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({
    log, account: ACCOUNT, taskArn: TASK_ARN, exitCode, failDocker, failTerraform, missingVariable: MISSING_VARIABLE, outputs: OUTPUTS,
  }));
  for (const tool of ['terraform', 'aws', 'docker']) {
    writeFileSync(join(bin, tool), FAKE);
    chmodSync(join(bin, tool), 0o755);
  }
  return { root, infra, bin, log, config, commit: git(root, 'rev-parse', 'HEAD') };
}

function runScript(ctx, args, extraEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TF_VAR_')));
  const result = spawnSync(join(ctx.infra, 'env.sh'), args, {
    cwd: work,
    env: { ...env, ...extraEnv, PATH: `${ctx.bin}:${process.env.PATH}`, FAKE_CONFIG: ctx.config },
    encoding: 'utf8',
    input: '',
    timeout: 30_000,
  });
  const calls = readFileSync(ctx.log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { status: result.status, stdout: result.stdout, output: `${result.stdout}${result.stderr}`, calls };
}

const show = (calls) => calls.map((c) => `${c.tool} ${c.args.join(' ')}`).join('\n  ');
const text = (call) => `${call.args.join(' ')} ${Object.entries(call.tfVars).map(([k, v]) => `${k.slice(7)}=${v}`).join(' ')}`;
const isTf = (sub) => (c) => c.tool === 'terraform' && c.args.includes(sub);
const isAws = (...words) => (c) => c.tool === 'aws' && words.every((w) => c.args.includes(w));
const isDocker = (sub, image) => (c) =>
  c.tool === 'docker' && c.args.includes(sub) && c.args.some((a) => a === image || a.endsWith(`=${image}`));
const varIs = (call, name, value) => new RegExp(`(^|\\s)(-var[= ])?${name}=${value}(\\s|$)`).test(text(call));
const sameFile = (a, b) => existsSync(a) && realpathSync(a) === realpathSync(b);
const usesTfvars = (call, ctx) =>
  call.args.some((a, i) => {
    const file = a.startsWith('-var-file=') ? a.slice(10) : a === '-var-file' ? call.args[i + 1] : null;
    if (!file) return false;
    return sameFile(isAbsolute(file) ? file : join(call.dir, file), join(ctx.infra, 'env.auto.tfvars'));
  });
const changes = (calls) =>
  calls.filter((c) => isTf('apply')(c) || c.tool === 'docker' || isAws('ecs')(c) || isAws('ecr')(c));
// The value after a flag, given as `--flag value` or `--flag=value`.
const flag = (args, name) => {
  const i = args.findIndex((a) => a === name || a.startsWith(`${name}=`));
  return i < 0 ? undefined : args[i] === name ? args[i + 1] : args[i].slice(name.length + 1);
};

test('[R12] env.sh up applies with no tasks, pushes the server image then the worker image, migrates, then applies with one task of each', () => {
  const ctx = setup();
  const { status, output, calls } = runScript(ctx, ['up']);
  assert.equal(status, 0, `${output}\n  ${show(calls)}`);
  const all = show(calls);

  const applies = calls.map((c, i) => [c, i]).filter(([c]) => isTf('apply')(c));
  assert.equal(applies.length, 2, `two applies expected:\n  ${all}`);
  const [[apply1, a1], [apply2, a2]] = applies;
  for (const apply of [apply1, apply2]) {
    assert.ok(apply.args.includes('-input=false'), `apply must refuse a missing variable rather than ask: ${text(apply)}`);
    assert.ok(!apply.args.includes('-auto-approve'), 'the "yes" prompt must be kept');
    assert.ok(usesTfvars(apply, ctx), `apply must read infra/env.auto.tfvars: ${text(apply)}`);
    assert.ok(varIs(apply, 'api_image_tag', ctx.commit), `apply must use the commit as the image tag: ${text(apply)}`);
  }
  assert.ok(varIs(apply1, 'api_desired_count', 0) && varIs(apply1, 'services_desired_count', 0),
    `the first apply must run no task: ${text(apply1)}`);
  assert.ok(varIs(apply2, 'api_desired_count', 1) && varIs(apply2, 'services_desired_count', 1),
    `the second apply must run one task of the API and of each service: ${text(apply2)}`);

  const serverImage = `${REPOSITORY}:${ctx.commit}`;
  const workerImage = `${WORKER_REPOSITORY}:${ctx.commit}`;
  const serverBuild = calls.findIndex(isDocker('build', serverImage));
  const serverPush = calls.findIndex(isDocker('push', serverImage));
  const workerBuild = calls.findIndex(isDocker('build', workerImage));
  const workerPush = calls.findIndex(isDocker('push', workerImage));
  const migrate = calls.findIndex(isAws('ecs', 'run-task'));
  assert.ok(serverBuild > a1 && serverPush > serverBuild, `the server image must be built and pushed after the first apply:\n  ${all}`);
  assert.ok(workerBuild > serverPush, `the worker image must be built after the server image is pushed:\n  ${all}`);
  assert.ok(workerPush > workerBuild, `the worker image must be pushed:\n  ${all}`);
  assert.ok(migrate > workerPush && a2 > migrate, `the migration must come after both pushes, and before the second apply:\n  ${all}`);

  const login = calls.findIndex((c) => c.tool === 'docker' && c.args.includes('login'));
  assert.ok(login >= 0 && login < serverPush, `docker must sign in to ECR before the pushes:\n  ${all}`);
  assert.ok(calls[login].args.includes(REGISTRY), `docker login must name the registry of both images: ${calls[login].args.join(' ')}`);

  const build = calls[workerBuild].args;
  assert.equal(flag(build, '--platform'), 'linux/arm64', `the worker image must be for ARM64: ${build.join(' ')}`);
  assert.equal(flag(build, '--target'), 'production', `the worker image must be the production stage: ${build.join(' ')}`);
  const dockerfile = flag(build, '-f') ?? flag(build, '--file');
  assert.ok(dockerfile && sameFile(isAbsolute(dockerfile) ? dockerfile : join(calls[workerBuild].dir, dockerfile), join(ctx.root, 'server', 'Dockerfile.worker')),
    `the worker image must be built from server/Dockerfile.worker: ${build.join(' ')}`);
  assert.ok(build.some((a) => sameFile(a, join(ctx.root, 'server'))), `the worker build must use server/ as its context: ${build.join(' ')}`);
  assert.equal(calls.filter((c) => c.tool === 'docker' && c.args.includes('build')).length, 2, `two images expected:\n  ${all}`);

  assert.ok(output.includes(API_URL), 'the address must still be printed');
});

for (const [name, step] of [['build', 'build'], ['push', 'push']]) {
  test(`[R13] a failed worker image ${name} stops before the migration`, () => {
    const ctx = setup({ failDocker: [step, 'peekaboo-worker'] });
    const { status, output, calls } = runScript(ctx, ['up']);
    assert.notEqual(status, 0);
    assert.match(output, /fake docker .* failed/);
    assert.ok(calls.some(isDocker(step, `${WORKER_REPOSITORY}:${ctx.commit}`)), `the worker image ${name} must have run:\n  ${show(calls)}`);
    assert.equal(calls.filter(isAws('ecs', 'run-task')).length, 0, show(calls));
    assert.equal(calls.filter(isTf('apply')).length, 1, show(calls));
  });
}

test('[R14] env.sh up stops with Terraform\'s message when a variable such as ses_from_address is missing, before anything changes', () => {
  const ctx = setup({ tfvars: 'google_client_id = "test.apps.googleusercontent.com"\n', failTerraform: 'apply' });
  const { status, output, calls } = runScript(ctx, ['up']);
  assert.notEqual(status, 0);
  assert.ok(output.includes(MISSING_VARIABLE), output);
  const applies = calls.filter(isTf('apply'));
  assert.equal(applies.length, 1, show(calls));
  assert.ok(applies[0].args.includes('-input=false'), `Terraform must refuse rather than ask: ${text(applies[0])}`);
  assert.deepEqual(changes(calls).filter((c) => !isTf('apply')(c)).map((c) => `${c.tool} ${c.args.join(' ')}`), []);
});

test('[R14] env.sh up without infra/env.auto.tfvars says to set ses_from_address too, before anything changes', () => {
  const ctx = setup({ tfvars: null });
  const { status, output, calls } = runScript(ctx, ['up']);
  assert.notEqual(status, 0);
  assert.match(output, /env\.auto\.tfvars/);
  assert.match(output, /google_client_id/);
  assert.match(output, /ses_from_address/);
  assert.deepEqual(changes(calls).map((c) => `${c.tool} ${c.args.join(' ')}`), []);
});

test('[R15] env.sh down destroys without asking for ses_from_address, so an infra/env.auto.tfvars from before #33 still works', () => {
  const ctx = setup({ tfvars: 'google_client_id = "test.apps.googleusercontent.com"\n' });
  const { status, output, calls } = runScript(ctx, ['down']);
  assert.equal(status, 0, `${output}\n  ${show(calls)}`);
  const destroy = calls.find(isTf('destroy'));
  assert.ok(destroy, show(calls));
  assert.ok(usesTfvars(destroy, ctx), `destroy must read infra/env.auto.tfvars: ${text(destroy)}`);
  assert.match(text(destroy), /(^|\s)(-var[= ])?ses_from_address=\S+@\S+/, `destroy must give ses_from_address a value: ${text(destroy)}`);
  assert.ok(!destroy.args.includes('-auto-approve'), 'the "yes" prompt must be kept');
  assert.equal(calls.filter((c) => c.tool === 'docker' || isTf('apply')(c)).length, 0, show(calls));
});
