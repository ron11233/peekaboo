// infra/load-test.sh, the load test on AWS of ticket #37. It runs on a copy of the script in a
// temporary folder, with fake `terraform`, `aws` and `curl` commands that record how they were
// called and answer with recorded responses, so nothing reaches AWS and the operator's own infra/
// files are never read or changed.
//
// R7  start: refuses without infra/backend.hcl or when the API service runs no task; applies
//     load_test=true with the deployed image tag, the counts of `up` and infra/env.auto.tfvars, keeping
//     the "yes" prompt; finds the shop's public IP and checks from this machine that
//     http://shop-001.<ip-with-dashes>.sslip.io:8080/item/1 loads, with a clear message if not
// R8  seed: refuses before start; runs the seed task in the app security group and the public
//     subnets with a public IP, with LOAD_SHOP_DOMAIN=<ip-with-dashes>.sslip.io; waits for it,
//     prints its log, and fails on a non-zero exit
// R9  report: refuses before seed and before the judged window starts; runs the report task with
//     --judge-from <seed + 15 minutes> and prints its log; prints jobs waiting and oldest job age per
//     queue per minute, the scaling activity and running tasks of each worker, and the dead-letter
//     jobs since the judged window started; overall PASS needs the database's PASS and no dead-letter
//     job; warns, without failing, when the shop's IP changed since the seed; saves its output in a
//     git-ignored file
// R10 stop: applies load_test=false the same way; safe to run twice
// R11 leftovers: lists any peekaboo ECS cluster, RDS instance or SQS queue and exits non-zero if
//     any is left, needing no Terraform
// R12 usage; every aws call is in eu-north-1
// R13 git ignores infra/.load-test/, where the state and the reports are kept
//
// Contracts: `infra/load-test.sh start|seed|report|stop|leftovers`; the state file
// infra/.load-test/state with the lines `seeded=<unix seconds>` and `shop_ip=<ip>`; the database
// report prints the line `Database verdict: PASS` (or FAIL); the script ends its report with
// `Overall: PASS` (or FAIL); the log streams are ecs/<container>/<task id>.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../load-test.sh', import.meta.url));
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ACCOUNT = '123456789012';
const TAG = 'abcdef0123456789abcdef0123456789abcdef01';
const SHOP_TASK = `arn:aws:ecs:eu-north-1:${ACCOUNT}:task/peekaboo/5h0p0000aaaa`;
const SHOP_IP = '3.80.1.2';
const SHOP_URL = 'http://shop-001.3-80-1-2.sslip.io:8080/item/1';
const OUTPUTS = {
  api_image_tag: TAG,
  ecs_cluster_name: 'peekaboo',
  migrate_subnet_ids: 'subnet-aaa111,subnet-bbb222',
  migrate_security_group_id: 'sg-app333',
  load_test_seed_task_definition: 'peekaboo-load-test-seed',
  load_test_report_task_definition: 'peekaboo-load-test-report',
  load_test_log_group_name: '/ecs/peekaboo-load-test',
};
const TASKS = {
  'peekaboo-load-test-seed': { container: 'load-test-seed', id: '5eed00001111', exitCode: 0, log: ['Deleted 0 earlier load-test User(s). Wrote 10000 Active Watch(es).'] },
  'peekaboo-load-test-report': {
    container: 'load-test-report',
    id: 'a990000r2222',
    exitCode: 0,
    log: ['Load test report, from 2026-12-08T10:00:00Z to 2026-12-08T11:01:00Z', 'Checks: 40000 per second 11.1', 'Database verdict: PASS', '{"checks":{"total":40000}}'],
  },
};
// Recorded answers of `aws cloudwatch get-metric-statistics ... --output text`, per queue and metric.
const METRICS = {
  'peekaboo-plain-check': {
    ApproximateNumberOfMessagesVisible: '2026-12-08T10:00:00+00:00\t12.0\n2026-12-08T10:01:00+00:00\t240.0',
    ApproximateAgeOfOldestMessage: '2026-12-08T10:00:00+00:00\t8.0\n2026-12-08T10:01:00+00:00\t61.0',
  },
  'peekaboo-browser-check': {
    ApproximateNumberOfMessagesVisible: '2026-12-08T10:00:00+00:00\t31.0',
    ApproximateAgeOfOldestMessage: '2026-12-08T10:00:00+00:00\t95.0',
  },
  'peekaboo-first-check': {
    ApproximateNumberOfMessagesVisible: '2026-12-08T10:00:00+00:00\t1.0',
    ApproximateAgeOfOldestMessage: '2026-12-08T10:00:00+00:00\t4.0',
  },
};
const SCALING = {
  'service/peekaboo/peekaboo-plain-check-worker': '2026-12-08T10:02:10.000000+00:00\tSuccessful\tSetting desired count to 5.',
  'service/peekaboo/peekaboo-browser-check-worker': '2026-12-08T10:03:20.000000+00:00\tSuccessful\tSetting desired count to 3.',
  'service/peekaboo/peekaboo-first-check-worker': '2026-12-08T10:04:30.000000+00:00\tSuccessful\tSetting desired count to 2.',
};
const WORKERS = 'peekaboo-plain-check-worker\t5\t5\npeekaboo-browser-check-worker\t3\t3\npeekaboo-first-check-worker\t1\t1';

const work = mkdtempSync(join(tmpdir(), 'peekaboo-load-test-sh-'));
after(() => rmSync(work, { recursive: true, force: true }));
let count = 0;

// Each fake appends one JSON line per call: the tool, its arguments and its folder.
const FAKE = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const [tool, args] = [process.argv[1].split('/').pop(), process.argv.slice(2)];
const config = JSON.parse(readFileSync(process.env.FAKE_CONFIG, 'utf8'));
const chdir = args.find((a) => a.startsWith('-chdir='));
appendFileSync(config.log, JSON.stringify({ tool, args, dir: chdir ? chdir.slice(7) : process.cwd() }) + '\\n');
const has = (...words) => words.every((w) => args.includes(w));
const after = (flag) => { const i = args.indexOf(flag); if (i >= 0) return args[i + 1]; const a = args.find((x) => x.startsWith(flag + '=')); return a && a.slice(flag.length + 1); };
const out = (text) => process.stdout.write(text === '' ? '' : text + '\\n');
const fail = (message, code = 254) => { console.error(message); process.exit(code); };
const tasks = Object.entries(config.tasks).map(([family, t]) => ({ family, ...t, arn: 'arn:aws:ecs:eu-north-1:${ACCOUNT}:task/peekaboo/' + t.id }));
if (tool === 'aws') {
  if (has('ecs', 'describe-services')) {
    if (args.includes('peekaboo-api')) {
      if (config.apiRunning === undefined) fail('An error occurred (ClusterNotFoundException) when calling the DescribeServices operation: Cluster not found.');
      out(config.apiRunning);
    } else out(config.workers);
  } else if (has('ecs', 'list-tasks')) out(config.shopTask ?? 'None');
  else if (has('ecs', 'run-task')) {
    const task = tasks.find((t) => t.family === after('--task-definition'));
    if (!task) fail('fake aws: no task definition ' + after('--task-definition'));
    out(task.arn);
  } else if (has('ecs', 'wait')) {}
  else if (has('ecs', 'describe-tasks')) {
    const arn = after('--tasks');
    if (arn === config.shopTask) out(config.eni);
    else { const task = tasks.find((t) => t.arn === arn); if (!task) fail('fake aws: no task ' + arn); out(String(task.exitCode)); }
  } else if (has('ec2', 'describe-network-interfaces')) out(after('--network-interface-ids') === config.eni ? config.shopIp : 'None');
  else if (has('logs', 'get-log-events')) {
    const task = tasks.find((t) => after('--log-stream-name') === 'ecs/' + t.container + '/' + t.id && after('--log-group-name') === '/ecs/peekaboo-load-test');
    if (!task) fail('An error occurred (ResourceNotFoundException) when calling the GetLogEvents operation: The specified log stream does not exist.');
    out(task.log.join('\\n'));
  } else if (has('cloudwatch', 'get-metric-statistics')) {
    const queue = (after('--dimensions') ?? '').replace('Name=QueueName,Value=', '');
    if (queue.endsWith('-dead')) out(config.dead[queue] ?? 'None');
    else out(config.metrics[queue]?.[after('--metric-name')] ?? '');
  } else if (has('application-autoscaling', 'describe-scaling-activities')) out(config.scaling[after('--resource-id')] ?? '');
  else if (has('ecs', 'list-clusters')) out(config.leftovers.clusters);
  else if (has('rds', 'describe-db-instances')) out(config.leftovers.dbs);
  else if (has('sqs', 'list-queues')) out(config.leftovers.queues);
  else fail('fake aws: unexpected call ' + args.join(' '), 1);
} else if (tool === 'terraform') {
  if (has('output')) {
    const rest = args.filter((a) => !a.startsWith('-'));
    const name = rest[rest.indexOf('output') + 1];
    if (!(name in config.outputs)) fail('Error: Output "' + name + '" not found', 1);
    out(config.outputs[name]);
  } else if (has('apply') && config.failApply) fail('Error: fake terraform apply failed', 1);
  else out('fake terraform ok');
} else if (tool === 'curl') {
  if (!config.curlOk) fail('curl: (6) Could not resolve host', 6);
}
`;

// A copy of infra/ with load-test.sh, backend.hcl, env.auto.tfvars and fakes on PATH.
function setup({ backend = true, tfvars = true, ...overrides } = {}) {
  assert.ok(existsSync(SCRIPT), 'infra/load-test.sh is missing');
  const root = join(work, String(++count));
  const infra = join(root, 'infra');
  const bin = join(root, 'bin');
  mkdirSync(join(infra, 'env'), { recursive: true });
  mkdirSync(bin);
  copyFileSync(SCRIPT, join(infra, 'load-test.sh'));
  chmodSync(join(infra, 'load-test.sh'), 0o755);
  if (backend) writeFileSync(join(infra, 'backend.hcl'), 'bucket = "peekaboo-tfstate-test"\nregion = "eu-north-1"\n');
  if (tfvars) writeFileSync(join(infra, 'env.auto.tfvars'), 'google_client_id = "test.apps.googleusercontent.com"\n');
  const log = join(root, 'calls.log');
  writeFileSync(log, '');
  const config = join(root, 'config.json');
  writeFileSync(
    config,
    JSON.stringify({
      log,
      apiRunning: '1',
      shopTask: SHOP_TASK,
      eni: 'eni-0abc1234',
      shopIp: SHOP_IP,
      curlOk: true,
      failApply: false,
      tasks: TASKS,
      metrics: METRICS,
      dead: {},
      scaling: SCALING,
      workers: WORKERS,
      leftovers: { clusters: '', dbs: '', queues: 'None' },
      outputs: OUTPUTS,
      ...overrides,
    }),
  );
  for (const tool of ['terraform', 'aws', 'curl']) {
    writeFileSync(join(bin, tool), FAKE);
    chmodSync(join(bin, tool), 0o755);
  }
  return { root, infra, bin, log, config, stateDir: join(infra, '.load-test') };
}

function runScript(ctx, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TF_VAR_') && !k.startsWith('AWS_')));
  const result = spawnSync(join(ctx.infra, 'load-test.sh'), args, {
    // Run from elsewhere: the script must find its files from its own location.
    cwd: work,
    env: { ...env, PATH: `${ctx.bin}:${process.env.PATH}`, FAKE_CONFIG: ctx.config },
    encoding: 'utf8',
    input: '',
    timeout: 60_000,
  });
  const calls = readFileSync(ctx.log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { status: result.status, stdout: result.stdout, output: `${result.stdout}${result.stderr}`, calls };
}

// Writes the state that seed leaves behind, as if the seed ran `ago` seconds before.
function seeded(ctx, ago, ip = SHOP_IP) {
  mkdirSync(ctx.stateDir, { recursive: true });
  const at = Math.floor(Date.now() / 1000) - ago;
  writeFileSync(join(ctx.stateDir, 'state'), `seeded=${at}\nshop_ip=${ip}\n`);
  return at;
}

const iso = (seconds) => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const show = (calls) => calls.map((c) => `${c.tool} ${c.args.join(' ')}`).join('\n  ');
const isTf = (sub) => (c) => c.tool === 'terraform' && c.args.includes(sub);
const isAws = (...words) => (c) => c.tool === 'aws' && words.every((w) => c.args.includes(w));
const arg = (call, flag) => {
  const i = call.args.indexOf(flag);
  if (i >= 0) return call.args[i + 1];
  const a = call.args.find((x) => x.startsWith(`${flag}=`));
  return a?.slice(flag.length + 1);
};
const varIs = (call, name, value) => call.args.some((a, i) => a === `${name}=${value}` && (call.args[i - 1] === '-var' || i === 0)) || call.args.includes(`-var=${name}=${value}`);
const usesTfvars = (call, ctx) =>
  call.args.some((a, i) => {
    const file = a.startsWith('-var-file=') ? a.slice(10) : a === '-var-file' ? call.args[i + 1] : null;
    if (!file) return false;
    const full = isAbsolute(file) ? file : join(call.dir, file);
    return existsSync(full) && realpathSync(full) === realpathSync(join(ctx.infra, 'env.auto.tfvars'));
  });
const changes = (calls) => calls.filter((c) => isTf('apply')(c) || isTf('destroy')(c) || isAws('ecs', 'run-task')(c));
// The lines under the first heading that matches, up to the next blank line.
function section(output, heading) {
  const lines = output.split('\n');
  const start = lines.findIndex((line) => heading.test(line));
  assert.ok(start >= 0, `no heading ${heading} in:\n${output}`);
  const end = lines.findIndex((line, i) => i > start && line.trim() === '');
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}
const everyAwsCallInUsEast1 = (calls) => {
  for (const call of calls.filter((c) => c.tool === 'aws')) {
    assert.equal(arg(call, '--region'), 'eu-north-1', `an aws call outside eu-north-1: aws ${call.args.join(' ')}`);
  }
};

// Usage --------------------------------------------------------------------------------------------

for (const [name, args] of [
  ['no argument', []],
  ['an unknown argument', ['sideways']],
]) {
  test(`[#37 R12] load-test.sh with ${name} prints its usage, exits non-zero and runs nothing`, () => {
    const ctx = setup();
    const { status, output, calls } = runScript(ctx, args);
    assert.notEqual(status, 0);
    assert.match(output, /usage/i);
    for (const word of ['start', 'seed', 'report', 'stop', 'leftovers']) assert.match(output, new RegExp(word));
    assert.deepEqual(calls, []);
  });
}

// Refusals before anything changes ---------------------------------------------------------------

for (const command of ['start', 'seed', 'report', 'stop']) {
  test(`[#37 R7][#37 R10] ${command} refuses without infra/backend.hcl and runs nothing`, () => {
    const ctx = setup({ backend: false });
    const { status, output, calls } = runScript(ctx, [command]);
    assert.notEqual(status, 0);
    assert.match(output, /backend\.hcl/);
    assert.deepEqual(calls, []);
  });
}

for (const [name, apiRunning] of [
  ['no API service', 'None'],
  ['an API service with no task', '0'],
  ['no cluster', undefined],
]) {
  test(`[#37 R7][#37 R8][#37 R9][#37 R10] every command refuses with ${name}, says to run env.sh up, and changes nothing`, () => {
    for (const command of ['start', 'seed', 'report', 'stop']) {
      const ctx = setup({ apiRunning });
      seeded(ctx, 3700);
      const { status, output, calls } = runScript(ctx, [command]);
      assert.notEqual(status, 0, `${command}: ${output}`);
      assert.match(output, /env\.sh up/, `${command}: ${output}`);
      assert.deepEqual(changes(calls).map((c) => c.args.join(' ')), [], command);
      // Paired: it did ask.
      assert.ok(calls.some(isAws('ecs', 'describe-services')), `${command}:\n  ${show(calls)}`);
    }
  });
}

// start --------------------------------------------------------------------------------------------

test('[#37 R7][#37 R12] start applies load_test=true with the deployed tag, then checks that the shop loads through sslip.io', () => {
  const ctx = setup();
  const { status, output, calls } = runScript(ctx, ['start']);
  assert.equal(status, 0, `${output}\n  ${show(calls)}`);
  everyAwsCallInUsEast1(calls);

  const init = calls.findIndex(isTf('init'));
  const applies = calls.filter(isTf('apply'));
  assert.equal(applies.length, 1, show(calls));
  const apply = applies[0];
  assert.ok(init >= 0 && init < calls.indexOf(apply), show(calls));
  assert.ok(calls[init].args.some((a) => a.includes('backend.hcl')), `init must use backend.hcl: ${calls[init].args.join(' ')}`);
  assert.equal(realpathSync(apply.dir), realpathSync(join(ctx.infra, 'env')), 'apply must run in infra/env');
  for (const [name, value] of [['load_test', 'true'], ['api_image_tag', TAG], ['api_desired_count', '1'], ['services_desired_count', '1']]) {
    assert.ok(varIs(apply, name, value), `apply must set ${name}=${value}: ${apply.args.join(' ')}`);
  }
  assert.ok(usesTfvars(apply, ctx), `apply must read infra/env.auto.tfvars: ${apply.args.join(' ')}`);
  assert.ok(!apply.args.includes('-auto-approve'), 'the "yes" prompt must be kept');

  const curl = calls.find((c) => c.tool === 'curl');
  assert.ok(curl, `the shop was not checked:\n  ${show(calls)}`);
  assert.ok(curl.args.includes(SHOP_URL), `curl must load ${SHOP_URL}: ${curl.args.join(' ')}`);
  assert.ok(calls.indexOf(curl) > calls.indexOf(apply));
  const listed = calls.find(isAws('ecs', 'list-tasks'));
  assert.equal(arg(listed, '--service-name'), 'peekaboo-load-shop');
  assert.ok(calls.some((c) => isAws('ec2', 'describe-network-interfaces')(c) && c.args.includes('eni-0abc1234')), show(calls));
  assert.ok(output.includes(SHOP_URL), output);
  assert.equal(calls.filter(isAws('ecs', 'run-task')).length, 0);
});

test('[#37 R7] start without infra/env.auto.tfvars applies without a var file', () => {
  const ctx = setup({ tfvars: false });
  const { status, output, calls } = runScript(ctx, ['start']);
  assert.equal(status, 0, `${output}\n  ${show(calls)}`);
  const apply = calls.find(isTf('apply'));
  assert.ok(apply && !apply.args.some((a) => a.startsWith('-var-file')), show(calls));
});

test('[#37 R7] start stops with a clear message when the shop does not load through sslip.io', () => {
  const ctx = setup({ curlOk: false });
  const { status, output, calls } = runScript(ctx, ['start']);
  assert.notEqual(status, 0);
  assert.ok(output.includes(SHOP_URL), `the message must name the address:\n${output}`);
  assert.match(output, /sslip\.io/);
  assert.ok(calls.some((c) => c.tool === 'curl'), show(calls));
});

test('[#37 R7] start stops with a clear message when the shop has no running task', () => {
  const ctx = setup({ shopTask: 'None' });
  const { status, output, calls } = runScript(ctx, ['start']);
  assert.notEqual(status, 0);
  assert.match(output, /peekaboo-load-shop|load shop/i);
  assert.equal(calls.filter((c) => c.tool === 'curl').length, 0, show(calls));
  assert.equal(calls.filter(isTf('apply')).length, 1, show(calls));
});

// seed ---------------------------------------------------------------------------------------------

test('[#37 R8] seed refuses before start, and runs no task', () => {
  const ctx = setup({ shopTask: 'None' });
  const { status, output, calls } = runScript(ctx, ['seed']);
  assert.notEqual(status, 0);
  assert.match(output, /load-test\.sh start/);
  assert.deepEqual(changes(calls).map((c) => c.args.join(' ')), []);
  assert.ok(!existsSync(join(ctx.stateDir, 'state')), 'a refused seed recorded a seed');
});

test('[#37 R8][#37 R12] seed runs the seed task on the shop\'s sslip.io names in the app group, waits for it and prints its log', () => {
  const ctx = setup();
  const before = Math.floor(Date.now() / 1000);
  const { status, output, calls } = runScript(ctx, ['seed']);
  assert.equal(status, 0, `${output}\n  ${show(calls)}`);
  everyAwsCallInUsEast1(calls);
  assert.equal(calls.filter(isTf('apply')).length, 0, 'seed must not apply');

  const runs = calls.filter(isAws('ecs', 'run-task'));
  assert.equal(runs.length, 1, show(calls));
  const run = runs[0];
  assert.equal(arg(run, '--task-definition'), 'peekaboo-load-test-seed');
  assert.equal(arg(run, '--cluster'), 'peekaboo');
  assert.equal(arg(run, '--launch-type'), 'FARGATE');
  const network = arg(run, '--network-configuration');
  for (const part of ['subnet-aaa111', 'subnet-bbb222', 'sg-app333', 'assignPublicIp=ENABLED']) {
    assert.ok(network.includes(part), `the network must include ${part}: ${network}`);
  }
  const overrides = JSON.parse(arg(run, '--overrides'));
  assert.equal(overrides.containerOverrides[0].name, 'load-test-seed');
  assert.deepEqual(overrides.containerOverrides[0].environment, [{ name: 'LOAD_SHOP_DOMAIN', value: '3-80-1-2.sslip.io' }]);

  const arn = `arn:aws:ecs:eu-north-1:${ACCOUNT}:task/peekaboo/5eed00001111`;
  const waited = calls.findIndex((c) => isAws('ecs', 'wait', 'tasks-stopped')(c) && c.args.includes(arn));
  const described = calls.findIndex((c) => isAws('ecs', 'describe-tasks')(c) && c.args.includes(arn));
  assert.ok(waited > calls.indexOf(run) && described > waited, `the script must wait for the task, then read its exit code:\n  ${show(calls)}`);
  assert.match(output, /Wrote 10000 Active Watch/, 'the seed\'s log is not printed');

  const state = readFileSync(join(ctx.stateDir, 'state'), 'utf8');
  const at = Number(state.match(/^seeded=(\d+)$/m)?.[1]);
  assert.ok(at >= before - 1 && at <= Math.floor(Date.now() / 1000), `seeded=${at}`);
  assert.match(state, /^shop_ip=3\.80\.1\.2$/m);
});

test('[#37 R8] seed fails when the seed task fails, after printing its log', () => {
  const ctx = setup({
    tasks: { ...TASKS, 'peekaboo-load-test-seed': { ...TASKS['peekaboo-load-test-seed'], exitCode: 1, log: ['The load shop does not answer at http://shop-001.3-80-1-2.sslip.io:8080/item/1'] } },
  });
  const { status, output } = runScript(ctx, ['seed']);
  assert.notEqual(status, 0);
  assert.match(output, /does not answer/);
  assert.match(output, /exit code: 1|exit code 1/i);
});

// report -------------------------------------------------------------------------------------------

test('[#37 R9] report refuses before seed, and runs no task', () => {
  const ctx = setup();
  const { status, output, calls } = runScript(ctx, ['report']);
  assert.notEqual(status, 0);
  assert.match(output, /load-test\.sh seed/);
  assert.deepEqual(changes(calls).map((c) => c.args.join(' ')), []);
});

test('[#37 R9] report refuses until the judged window has started, 15 minutes after the seed', () => {
  const ctx = setup();
  const at = seeded(ctx, 60);
  const { status, output, calls } = runScript(ctx, ['report']);
  assert.notEqual(status, 0);
  assert.ok(output.includes(iso(at + 900)), `the message must say when the window starts:\n${output}`);
  assert.deepEqual(changes(calls).map((c) => c.args.join(' ')), []);
});

test('[#37 R9][#37 R12] report runs the database report from 15 minutes after the seed, then shows the queues, scaling, workers and dead letters, PASS, and saves it', () => {
  const ctx = setup();
  const at = seeded(ctx, 3700);
  const { status, stdout, output, calls } = runScript(ctx, ['report']);
  assert.equal(status, 0, `${output}\n  ${show(calls)}`);
  everyAwsCallInUsEast1(calls);
  assert.equal(calls.filter(isTf('apply')).length, 0, 'report must not apply');

  const run = calls.find(isAws('ecs', 'run-task'));
  assert.equal(arg(run, '--task-definition'), 'peekaboo-load-test-report');
  assert.ok(arg(run, '--network-configuration').includes('sg-app333'));
  const overrides = JSON.parse(arg(run, '--overrides'));
  assert.equal(overrides.containerOverrides[0].name, 'load-test-report');
  assert.deepEqual(overrides.containerOverrides[0].command, ['node', 'dist/load-test-report.js', '--judge-from', iso(at + 900)]);
  assert.match(output, /Checks: 40000 per second 11\.1/, 'the database report is not printed');

  // Jobs waiting and oldest job age, per queue, per minute, as CloudWatch recorded them.
  for (const [queue, metrics] of Object.entries(METRICS)) {
    for (const [metric, heading] of [['ApproximateNumberOfMessagesVisible', /waiting/i], ['ApproximateAgeOfOldestMessage', /oldest/i]]) {
      const lines = section(output, new RegExp(`${queue}\\b(?!-dead).*${heading.source}|${heading.source}.*${queue}\\b(?!-dead)`, 'i'));
      for (const [time, value] of metrics[metric].split('\n').map((line) => line.split('\t'))) {
        assert.match(lines, new RegExp(`${time.replace(/\+/g, '\\+')}\\s+${value.replace('.', '\\.')}`), `${queue} ${metric} at ${time}:\n${lines}`);
      }
      const call = calls.find((c) => isAws('cloudwatch', 'get-metric-statistics')(c) && arg(c, '--metric-name') === metric && arg(c, '--dimensions') === `Name=QueueName,Value=${queue}`);
      assert.ok(call, `no ${metric} call for ${queue}`);
      assert.equal(arg(call, '--namespace'), 'AWS/SQS');
      assert.equal(arg(call, '--period'), '60');
      assert.equal(arg(call, '--statistics'), 'Maximum');
      assert.equal(arg(call, '--start-time'), iso(at));
    }
  }

  // The worker-count timeline and the tasks running now.
  for (const [resource, activity] of Object.entries(SCALING)) {
    const worker = resource.split('/').at(-1);
    const call = calls.find((c) => isAws('application-autoscaling', 'describe-scaling-activities')(c) && arg(c, '--resource-id') === resource);
    assert.ok(call, `no scaling activity read for ${worker}`);
    assert.equal(arg(call, '--service-namespace'), 'ecs');
    assert.match(section(output, new RegExp(`${worker}.*scal|scal.*${worker}`, 'i')), new RegExp(activity.split('\t')[2].replace('.', '\\.')));
  }
  const running = calls.find((c) => isAws('ecs', 'describe-services')(c) && c.args.includes('peekaboo-plain-check-worker'));
  assert.ok(running && running.args.includes('peekaboo-browser-check-worker') && running.args.includes('peekaboo-first-check-worker'), show(calls));
  for (const line of WORKERS.split('\n')) {
    assert.match(output, new RegExp(line.replace(/\t/g, '\\s+')), `running tasks: ${line}`);
  }

  // Dead letters since the judged window started.
  for (const queue of ['peekaboo-first-check-dead', 'peekaboo-plain-check-dead', 'peekaboo-browser-check-dead']) {
    const call = calls.find((c) => isAws('cloudwatch', 'get-metric-statistics')(c) && arg(c, '--dimensions') === `Name=QueueName,Value=${queue}`);
    assert.ok(call, `no dead-letter read for ${queue}`);
    assert.equal(arg(call, '--metric-name'), 'ApproximateNumberOfMessagesVisible');
    assert.equal(arg(call, '--start-time'), iso(at + 900));
  }

  assert.match(output, /^Overall: PASS$/m);
  assert.doesNotMatch(output, /warning/i);

  // Saved in a git-ignored file, with what was printed.
  const saved = readdirSync(ctx.stateDir).filter((name) => name !== 'state');
  assert.equal(saved.length, 1, `saved: ${saved}`);
  const file = readFileSync(join(ctx.stateDir, saved[0]), 'utf8');
  for (const line of ['Checks: 40000 per second 11.1', 'Overall: PASS', 'Setting desired count to 5.']) {
    assert.ok(file.includes(line), `the saved report lacks "${line}"`);
  }
  assert.ok(stdout.includes('Overall: PASS'));
});

test('[#37 R9] report says FAIL when a dead-letter queue held a job, even if the database says PASS', () => {
  const ctx = setup({ dead: { 'peekaboo-browser-check-dead': '2.0' } });
  seeded(ctx, 3700);
  const { status, output } = runScript(ctx, ['report']);
  assert.equal(status, 0, output);
  assert.match(output, /Database verdict: PASS/);
  assert.match(output, /^Overall: FAIL$/m);
  assert.match(section(output, /dead/i), /peekaboo-browser-check-dead\D+2\b/);
});

test('[#37 R9] report says FAIL when the database says FAIL, with no dead-letter job', () => {
  const report = TASKS['peekaboo-load-test-report'];
  const ctx = setup({ tasks: { ...TASKS, 'peekaboo-load-test-report': { ...report, log: report.log.map((line) => line.replace('Database verdict: PASS', 'Database verdict: FAIL')) } } });
  seeded(ctx, 3700);
  const { status, output } = runScript(ctx, ['report']);
  assert.equal(status, 0, output);
  assert.match(output, /^Overall: FAIL$/m);
  assert.match(section(output, /dead/i), /peekaboo-plain-check-dead\D+0\b/);
});

test('[#37 R9] report warns, without failing, when the shop\'s IP changed since the seed', () => {
  const ctx = setup({ shopIp: '3.80.9.9' });
  seeded(ctx, 3700);
  const { status, output, calls } = runScript(ctx, ['report']);
  assert.equal(status, 0, output);
  assert.match(output, /warning/i);
  assert.ok(output.includes('3.80.1.2') && output.includes('3.80.9.9'), `the warning must name both IPs:\n${output}`);
  assert.ok(calls.some(isAws('ecs', 'run-task')), 'the report did not run');
  assert.match(output, /^Overall: (PASS|FAIL)$/m);
});

test('[#37 R9] report fails when the report task fails', () => {
  const report = TASKS['peekaboo-load-test-report'];
  const ctx = setup({ tasks: { ...TASKS, 'peekaboo-load-test-report': { ...report, exitCode: 1, log: ['No Checks in the window, from a to b'] } } });
  seeded(ctx, 3700);
  const { status, output } = runScript(ctx, ['report']);
  assert.notEqual(status, 0);
  assert.match(output, /No Checks in the window/);
  assert.doesNotMatch(output, /Overall: PASS/);
});

// stop ---------------------------------------------------------------------------------------------

test('[#37 R10] stop applies load_test=false the same way, and is safe to run twice', () => {
  const ctx = setup();
  for (let round = 1; round <= 2; round += 1) {
    writeFileSync(ctx.log, '');
    const { status, output, calls } = runScript(ctx, ['stop']);
    assert.equal(status, 0, `round ${round}: ${output}\n  ${show(calls)}`);
    const applies = calls.filter(isTf('apply'));
    assert.equal(applies.length, 1, show(calls));
    for (const [name, value] of [['load_test', 'false'], ['api_image_tag', TAG], ['api_desired_count', '1'], ['services_desired_count', '1']]) {
      assert.ok(varIs(applies[0], name, value), `apply must set ${name}=${value}: ${applies[0].args.join(' ')}`);
    }
    assert.ok(usesTfvars(applies[0], ctx));
    assert.ok(!applies[0].args.includes('-auto-approve'));
    assert.equal(calls.filter(isTf('destroy')).length, 0);
    assert.equal(calls.filter(isAws('ecs', 'run-task')).length, 0);
  }
});

// leftovers ----------------------------------------------------------------------------------------

test('[#37 R11][#37 R12] leftovers says nothing is left, with the time, and needs no Terraform or backend', () => {
  const ctx = setup({ backend: false });
  const { status, output, calls } = runScript(ctx, ['leftovers']);
  assert.equal(status, 0, `${output}\n  ${show(calls)}`);
  everyAwsCallInUsEast1(calls);
  assert.equal(calls.filter((c) => c.tool === 'terraform').length, 0, show(calls));
  for (const words of [['ecs', 'list-clusters'], ['rds', 'describe-db-instances'], ['sqs', 'list-queues']]) {
    assert.ok(calls.some(isAws(...words)), `leftovers must ask ${words.join(' ')}:\n  ${show(calls)}`);
  }
  assert.match(output, /nothing/i);
  assert.match(output, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/, 'the time of the check is not shown');
});

test('[#37 R11] leftovers lists what is left and exits non-zero', () => {
  const ctx = setup({
    leftovers: {
      clusters: `arn:aws:ecs:eu-north-1:${ACCOUNT}:cluster/peekaboo`,
      dbs: 'peekaboo',
      queues: `https://sqs.eu-north-1.amazonaws.com/${ACCOUNT}/peekaboo-plain-check\thttps://sqs.eu-north-1.amazonaws.com/${ACCOUNT}/peekaboo-plain-check-dead`,
    },
  });
  const { status, output } = runScript(ctx, ['leftovers']);
  assert.notEqual(status, 0);
  for (const left of ['cluster/peekaboo', 'peekaboo-plain-check', 'peekaboo-plain-check-dead']) {
    assert.ok(output.includes(left), `${left} is not listed:\n${output}`);
  }
  assert.match(output, /(^|\s)peekaboo(\s|$)/m, `the RDS instance is not listed:\n${output}`);
});

test('[#37 R11] leftovers exits non-zero when only a queue is left', () => {
  const ctx = setup({ leftovers: { clusters: '', dbs: '', queues: `https://sqs.eu-north-1.amazonaws.com/${ACCOUNT}/peekaboo-first-check` } });
  const { status, output } = runScript(ctx, ['leftovers']);
  assert.notEqual(status, 0);
  assert.ok(output.includes('peekaboo-first-check'), output);
});

// git ----------------------------------------------------------------------------------------------

test('[#37 R13] git ignores the state and reports in infra/.load-test/, but not the script', () => {
  const ignored = (path) => spawnSync('git', ['check-ignore', '-q', '--no-index', path], { cwd: ROOT }).status === 0;
  assert.ok(ignored('infra/.load-test/state'), 'infra/.load-test/state is not ignored');
  assert.ok(ignored('infra/.load-test/report-20261208T110000Z.txt'), 'a saved report is not ignored');
  assert.ok(!ignored('infra/load-test.sh'), 'infra/load-test.sh is ignored');
});
