// The deploy steps of infra/env.sh up, ticket #32. Runs a copy of the script inside a temporary
// git repository, with fake `terraform`, `aws` and `docker` commands that record how they were
// called. Nothing reaches AWS or Docker, and the operator's own infra/ files are never read.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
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
const REPOSITORY = `${ACCOUNT}.dkr.ecr.eu-north-1.amazonaws.com/peekaboo-api`;
const TASK_ARN = `arn:aws:ecs:eu-north-1:${ACCOUNT}:task/peekaboo/f00dfeed1234`;
const API_URL = 'https://abc123xyz.execute-api.eu-north-1.amazonaws.com';
const OUTPUTS = {
  api_url: API_URL,
  ecr_repository_url: REPOSITORY,
  ecs_cluster_name: 'peekaboo',
  migrate_task_definition: 'peekaboo-migrate',
  migrate_subnet_ids: 'subnet-aaa111,subnet-bbb222',
  migrate_security_group_id: 'sg-app333',
  log_group_name: '/ecs/peekaboo-api',
};

const work = mkdtempSync(join(tmpdir(), 'peekaboo-env-sh-deploy-'));
after(() => rmSync(work, { recursive: true, force: true }));
let count = 0;

// Each fake appends one JSON line per call: the tool, its arguments, its folder and TF_VAR_ settings.
const FAKE = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const [tool, args] = [process.argv[1].split('/').pop(), process.argv.slice(2)];
const config = JSON.parse(readFileSync(process.env.FAKE_CONFIG, 'utf8'));
const chdir = args.find((a) => a.startsWith('-chdir='));
let stdin = '';
try { stdin = args.includes('--password-stdin') ? readFileSync(0, 'utf8') : ''; } catch {}
const tfVars = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('TF_VAR_')));
const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
appendFileSync(config.log, JSON.stringify({ tool, args, dir: chdir ? chdir.slice(7) : process.cwd(), tfVars, stdin, region }) + '\\n');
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
  if (has('output')) {
    const rest = args.filter((a) => !a.startsWith('-'));
    const name = rest[rest.indexOf('output') + 1];
    if (!name) out(JSON.stringify(Object.fromEntries(Object.entries(config.outputs).map(([k, v]) => [k, { value: v }]))));
    else if (!(name in config.outputs)) { console.error('Error: Output "' + name + '" not found'); process.exit(1); }
    else out(args.includes('-json') ? JSON.stringify(config.outputs[name]) : config.outputs[name]);
  } else out('fake terraform ok');
} else if (tool === 'docker') {
  if (config.failDocker && args.includes(config.failDocker)) { console.error('fake docker ' + config.failDocker + ' failed'); process.exit(1); }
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
// `tfvars` writes the git-ignored infra/env.auto.tfvars.
function setup({ tfvars = true, exitCode = 0, failDocker = '' } = {}) {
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
  writeFileSync(join(root, '.gitignore'), '.bin/\ncalls.log\nconfig.json\ninfra/backend.hcl\ninfra/env.auto.tfvars\n');
  writeFileSync(join(infra, 'backend.hcl'), 'bucket = "peekaboo-tfstate-test"\nregion = "eu-north-1"\n');
  if (tfvars) writeFileSync(join(infra, 'env.auto.tfvars'), 'google_client_id = "test.apps.googleusercontent.com"\n');
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'test');
  const log = join(root, 'calls.log');
  writeFileSync(log, '');
  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({ log, account: ACCOUNT, taskArn: TASK_ARN, exitCode, failDocker, outputs: OUTPUTS }));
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
const indexOf = (calls, match) => calls.findIndex(match);
const varIs = (call, name, value) => new RegExp(`(^|\\s)(-var[= ])?${name}=${value}(\\s|$)`).test(text(call));
const usesTfvars = (call, ctx) =>
  call.args.some((a, i) => {
    const file = a.startsWith('-var-file=') ? a.slice(10) : a === '-var-file' ? call.args[i + 1] : null;
    if (!file) return false;
    const full = isAbsolute(file) ? file : join(call.dir, file);
    return existsSync(full) && realpathSync(full) === realpathSync(join(ctx.infra, 'env.auto.tfvars'));
  });
const deployCalls = (calls) =>
  calls.filter((c) => isTf('apply')(c) || c.tool === 'docker' || isAws('ecs')(c) || isAws('ecr')(c));

test('[R1] env.sh up applies with no API task, builds and pushes the image, migrates, applies with one task, then prints the address', () => {
  const ctx = setup();
  const { status, stdout, output, calls } = runScript(ctx, ['up']);
  assert.equal(status, 0, `${output}\n  ${show(calls)}`);
  const all = show(calls);

  const applies = calls.map((c, i) => [c, i]).filter(([c]) => isTf('apply')(c));
  assert.equal(applies.length, 2, `two applies expected:\n  ${all}`);
  const [[apply1, a1], [apply2, a2]] = applies;
  const envDir = realpathSync(join(ctx.infra, 'env'));
  for (const apply of [apply1, apply2]) {
    assert.equal(realpathSync(apply.dir), envDir, `apply must run in infra/env: ${text(apply)}`);
    assert.ok(!apply.args.includes('-auto-approve'), 'the "yes" prompt must be kept');
    assert.ok(varIs(apply, 'api_image_tag', ctx.commit), `apply must use the commit as the image tag: ${text(apply)}`);
    assert.ok(usesTfvars(apply, ctx), `apply must read infra/env.auto.tfvars: ${text(apply)}`);
  }
  assert.ok(varIs(apply1, 'api_desired_count', 0), `the first apply must run no API task: ${text(apply1)}`);
  assert.ok(varIs(apply2, 'api_desired_count', 1), `the second apply must run one API task: ${text(apply2)}`);

  const account = indexOf(calls, isAws('sts', 'get-caller-identity'));
  assert.ok(account >= 0 && account < a1, `the account must be shown before anything changes:\n  ${all}`);
  assert.match(output, new RegExp(ACCOUNT));

  const image = `${REPOSITORY}:${ctx.commit}`;
  const build = indexOf(calls, (c) => c.tool === 'docker' && c.args.includes('build'));
  assert.ok(build > a1, `the image must be built after the first apply:\n  ${all}`);
  const buildArgs = calls[build].args.join(' ');
  assert.match(buildArgs, /--platform[= ]linux\/arm64/);
  assert.match(buildArgs, /--target[= ]production/);
  assert.ok(calls[build].args.includes(image) || buildArgs.includes(`=${image}`), `the build must tag ${image}: ${buildArgs}`);
  assert.ok(
    calls[build].args.some((a) => existsSync(a) && realpathSync(a) === realpathSync(join(ctx.root, 'server'))),
    `the build must use server/ as its context: ${buildArgs}`,
  );

  const push = calls.findIndex((c, i) => c.tool === 'docker' && ((c.args.includes('push') && c.args.includes(image)) || (i === build && c.args.includes('--push'))));
  assert.ok(push >= build, `the image must be pushed:\n  ${all}`);
  const login = indexOf(calls, (c) => c.tool === 'docker' && c.args.includes('login'));
  assert.ok(login >= 0 && login < push, `docker must sign in to ECR before the push:\n  ${all}`);
  assert.ok(calls[login].args.includes(REPOSITORY.split('/')[0]), `docker login must name the registry: ${calls[login].args.join(' ')}`);
  assert.equal(calls[login].stdin.trim(), 'fake-ecr-password', 'the ECR password must come from aws ecr get-login-password');

  const runTask = indexOf(calls, isAws('ecs', 'run-task'));
  assert.ok(runTask > push, `the migration must run after the push:\n  ${all}`);
  const runArgs = calls[runTask].args.join(' ');
  for (const part of ['peekaboo-migrate', 'subnet-aaa111', 'subnet-bbb222', 'sg-app333', 'FARGATE', 'ENABLED']) {
    assert.ok(runArgs.includes(part), `run-task must include ${part}: ${runArgs}`);
  }
  assert.match(runArgs, /--cluster[= ]peekaboo(\s|$)/);
  const waited = calls.findIndex((c, i) => i > runTask && isAws('ecs')(c) && c.args.some((a) => a.includes(TASK_ARN) || a.includes('f00dfeed1234')));
  assert.ok(waited > runTask && waited < a2, `env.sh must wait for the migrate task before the second apply:\n  ${all}`);
  assert.ok(a2 > runTask, `the second apply must come after the migration:\n  ${all}`);

  const lastLines = stdout.trim().split('\n').slice(-3).join('\n');
  assert.ok(lastLines.includes(API_URL), `the address must be printed at the end:\n${stdout.slice(-1000)}`);
  assert.equal(calls.filter(isTf('destroy')).length, 0);
});

test('[R2] a failed migration stops before the second apply and says where its logs are', () => {
  const ctx = setup({ exitCode: 1 });
  const { status, output, calls } = runScript(ctx, ['up']);
  assert.notEqual(status, 0);
  assert.ok(calls.some(isAws('ecs', 'run-task')), `the migration must have run:\n  ${show(calls)}`);
  assert.equal(calls.filter(isTf('apply')).length, 1, `only the first apply may run:\n  ${show(calls)}`);
  assert.match(output, /log/i);
  assert.ok(output.includes('/ecs/peekaboo-api'), `the log group must be named:\n${output}`);
  assert.ok(output.includes('f00dfeed1234'), `the task must be named, to find its log stream:\n${output}`);
  assert.ok(!output.includes(API_URL), 'no address may be printed');
});

test('[R2] a failed image build stops before the migration', () => {
  const ctx = setup({ failDocker: 'build' });
  const { status, calls } = runScript(ctx, ['up']);
  assert.notEqual(status, 0);
  assert.ok(calls.some((c) => c.tool === 'docker' && c.args.includes('build')), show(calls));
  assert.equal(calls.filter(isAws('ecs', 'run-task')).length, 0, show(calls));
  assert.equal(calls.filter(isTf('apply')).length, 1, show(calls));
});

for (const [name, change] of [
  ['a changed tracked file', (ctx) => appendFileSync(join(ctx.root, 'server', 'Dockerfile'), 'RUN true\n')],
  ['an untracked file', (ctx) => writeFileSync(join(ctx.root, 'server', 'new.ts'), 'export {};\n')],
]) {
  test(`[R3] env.sh up refuses a working tree with ${name}, before anything changes`, () => {
    const ctx = setup();
    change(ctx);
    const { status, output, calls } = runScript(ctx, ['up']);
    assert.notEqual(status, 0);
    assert.match(output, /commit/i);
    assert.deepEqual(deployCalls(calls).map((c) => `${c.tool} ${c.args.join(' ')}`), []);
  });
}

test('[R4] env.sh up without infra/env.auto.tfvars says how to create it, before anything changes', () => {
  const ctx = setup({ tfvars: false });
  const { status, output, calls } = runScript(ctx, ['up']);
  assert.notEqual(status, 0);
  assert.match(output, /env\.auto\.tfvars/);
  assert.match(output, /google_client_id/);
  assert.deepEqual(deployCalls(calls).map((c) => `${c.tool} ${c.args.join(' ')}`), []);
});

test('[R4] env.sh up without the file goes ahead when TF_VAR_google_client_id is set', () => {
  const ctx = setup({ tfvars: false });
  const { status, output, calls } = runScript(ctx, ['up'], { TF_VAR_google_client_id: 'x.apps.googleusercontent.com' });
  assert.equal(status, 0, `${output}\n  ${show(calls)}`);
  assert.equal(calls.filter(isTf('apply')).length, 2);
});

test('[R10] env.sh down destroys with the "yes" prompt kept, reading infra/env.auto.tfvars, and builds nothing', () => {
  const ctx = setup();
  writeFileSync(join(ctx.root, 'server', 'dirty.ts'), 'export {};\n');
  const { status, output, calls } = runScript(ctx, ['down']);
  assert.equal(status, 0, `${output}\n  ${show(calls)}`);
  const destroy = calls.find(isTf('destroy'));
  assert.ok(destroy, show(calls));
  assert.ok(!destroy.args.includes('-auto-approve'));
  assert.ok(usesTfvars(destroy, ctx), `destroy must read infra/env.auto.tfvars: ${text(destroy)}`);
  assert.equal(calls.filter((c) => c.tool === 'docker' || isTf('apply')(c) || isAws('ecs')(c)).length, 0, show(calls));
});

test('env.sh up runs every aws command in eu-north-1, even when the profile names no region', () => {
  const ctx = setup();
  const { status, output, calls } = runScript(ctx, ['up'], { AWS_REGION: '', AWS_DEFAULT_REGION: '', AWS_CONFIG_FILE: '/dev/null' });
  assert.equal(status, 0, `${output}\n  ${show(calls)}`);
  const aws = calls.filter((c) => c.tool === 'aws');
  assert.ok(aws.some(isAws('ecs', 'run-task')), `the migration must run:\n  ${show(calls)}`);
  for (const call of aws) {
    const named = call.args.join(' ').match(/--region[= ](\S+)/)?.[1];
    assert.equal(named ?? call.region, 'eu-north-1', `aws ${call.args.join(' ')} must run in eu-north-1`);
  }
});
