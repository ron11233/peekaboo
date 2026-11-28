// The type check and build run on the developer's machine.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { SERVER, path, run, runOk, withTempFile } from './helpers.mjs';

let install;
const installed = () => (install ??= runOk('npm', ['ci'], { cwd: SERVER }));
const npmRun = (script) => run('npm', ['run', script], { cwd: SERVER });

test('[R16][R22] a clean install from the lock file works with strict engine checks', async () => {
  assert.ok(existsSync(path('server', 'package-lock.json')), 'package-lock.json is missing');
  await runOk('npm', ['ci', '--engine-strict'], { cwd: SERVER });
});

test('[R22] the type check passes', async () => {
  await installed();
  const result = await npmRun('typecheck');
  assert.equal(result.code, 0, result.output);
});

test('[R22] the type check fails on a type error', async () => {
  await installed();
  const file = path('server', 'src', 'zz-type-probe.ts');
  await withTempFile(file, "export const probe: number = 'not a number';\n", async () => {
    const result = await npmRun('typecheck');
    assert.notEqual(result.code, 0, 'the type error was not reported');
    assert.match(result.output, /zz-type-probe\.ts/);
  });
});

test('[R22] the build passes and produces main.js', async () => {
  await installed();
  rmSync(path('server', 'dist'), { recursive: true, force: true });
  const result = await npmRun('build');
  assert.equal(result.code, 0, result.output);
  const built = readdirSync(path('server', 'dist'), { recursive: true });
  assert.ok(built.some((file) => file.endsWith('main.js')), 'dist has no main.js');
});
