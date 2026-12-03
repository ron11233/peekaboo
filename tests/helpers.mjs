// Shared helpers for the ticket #4 tests.
// The tests use their own Compose project, so `down -v` never wipes development data.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export { sleep };
export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const SERVER = join(ROOT, 'server');
export const PROJECT = 'peekaboo-test';
export const HEALTH_URL = 'http://127.0.0.1:3000/health';

export const path = (...parts) => join(ROOT, ...parts);
export const read = (...parts) => readFileSync(path(...parts), 'utf8');
export const readJson = (...parts) => JSON.parse(read(...parts));

// Settings from the developer's shell must not change what the tests see.
export const cleanEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('DATABASE_')));

export function run(command, args, { cwd = ROOT, env = cleanEnv(), timeout = 600_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env });
    let output = '';
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => (output += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    const done = (code) => {
      clearTimeout(timer);
      resolve({ code, output, stdout });
    };
    child.on('error', (error) => {
      output += error.message;
      done(-1);
    });
    child.on('close', done);
  });
}

export async function runOk(command, args, options) {
  const result = await run(command, args, options);
  assert.equal(result.code, 0, `\`${command} ${args.join(' ')}\` failed:\n${result.output.slice(-3000)}`);
  return result;
}

export const composeArgs = (args, files = []) => [
  'compose',
  '-p',
  PROJECT,
  ...files.flatMap((file) => ['-f', file]),
  ...args,
];

export const compose = (args, { files, ...options } = {}) =>
  run('docker', composeArgs(args, files), options);

export const composeOk = (args, { files, ...options } = {}) =>
  runOk('docker', composeArgs(args, files), options);

export async function composeConfig() {
  assert.ok(existsSync(path('compose.yaml')), 'compose.yaml is missing at the repo root');
  const { stdout } = await composeOk(['config', '--format', 'json']);
  return JSON.parse(stdout);
}

// Guards every command that starts or removes containers and volumes.
export async function preflight() {
  assert.ok(!existsSync(path('.env')), 'Move your .env aside: the tests need the default settings');
  const config = await composeConfig();
  for (const volume of Object.values(config.volumes ?? {})) {
    assert.ok(volume.name.startsWith(`${PROJECT}_`), `Volume "${volume.name}" has a fixed name; tests would wipe real data`);
  }
  for (const [name, service] of Object.entries(config.services)) {
    assert.ok(!service.container_name, `Service "${name}" must not set container_name`);
  }
}

export async function down({ volumes = true } = {}) {
  await preflight();
  await composeOk(['down', '--remove-orphans', ...(volumes ? ['-v'] : [])]);
}

// For `after` hooks: cleaning up must not hide the real test result.
export const cleanup = () => down().catch(() => {});

export async function up() {
  await preflight();
  await composeOk(['up', '--build', '-d']);
  await waitForHealth(200);
}

export async function health() {
  const started = Date.now();
  try {
    const response = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(10_000) });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text), ms: Date.now() - started };
  } catch (error) {
    return { status: 0, text: String(error), body: null, ms: Date.now() - started };
  }
}

export async function waitFor(description, check, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await sleep(500);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

export const waitForHealth = (status, timeout) =>
  waitFor(`/health to return ${status}`, async () => (await health()).status === status, timeout);

const PSQL = 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -tA -c "$1"';
const psqlArgs = (query) => ['exec', '-T', 'db', 'sh', '-c', PSQL, 'sh', query];

export const trySql = (query) => compose(psqlArgs(query));

export async function sql(query) {
  const { stdout } = await composeOk(psqlArgs(query));
  return stdout.trim().split('\n').filter(Boolean);
}

export async function inspect(service) {
  const { stdout } = await composeOk(['ps', '-a', '-q', service]);
  const id = stdout.trim();
  assert.ok(id, `No container exists for service "${service}"`);
  const result = await runOk('docker', ['inspect', id]);
  return JSON.parse(result.stdout)[0];
}

export const logs = async (service) => (await composeOk(['logs', '--no-color', service])).output;

// Runs `body` with an extra Compose file that changes some of one service's settings.
// A value of `null` removes the setting completely.
export async function withSettings(service, settings, body) {
  const directory = mkdtempSync(join(tmpdir(), 'peekaboo-'));
  const override = join(directory, 'override.yaml');
  const lines = Object.entries(settings).map(
    ([key, value]) => `      ${key}: ${value === null ? '!reset null' : JSON.stringify(value)}`,
  );
  writeFileSync(override, `services:\n  ${service}:\n    environment:\n${lines.join('\n')}\n`);
  try {
    return await body([path('compose.yaml'), override]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Creates a file for the duration of `body`, and refuses to overwrite an existing one.
export async function withTempFile(file, content, body) {
  writeFileSync(file, content, { flag: 'wx' });
  try {
    return await body();
  } finally {
    rmSync(file, { force: true });
  }
}
