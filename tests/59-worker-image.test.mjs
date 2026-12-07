// Ticket #33: the production image of the two workers with a browser, from server/Dockerfile.worker,
// which runs on ECS. tests/compose.worker-production.yaml builds it in place of the development one.
//
// R16 the production worker image runs the workers with NODE_ENV=production, and they refuse
//     ALLOWED_INTERNAL_HOSTS
// R17 Chromium launches in it as the unprivileged user `node`
// R18 the local stack still builds the development stage
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { cleanup, compose, composeOk, down, inspect, logs, path, preflight, waitFor, withSettings } from './helpers.mjs';

const PRODUCTION = path('tests', 'compose.worker-production.yaml');
const FILES = [path('compose.yaml'), PRODUCTION];
const WORKERS = ['worker', 'browser-check-worker'];

const env = (container) => Object.fromEntries(container.Config.Env.map((line) => line.split(/=(.*)/s).slice(0, 2)));

// Runs a one-off command in a fresh worker container, without starting anything else.
const runInWorker = (files, args) => compose(['run', '--rm', '--no-deps', '-T', 'worker', ...args], { files, timeout: 120_000 });

before(async () => {
  await preflight();
  await down();
});
after(cleanup);

test('[R18][R16] Compose builds the development worker image, and the production one only with the extra file', async () => {
  await composeOk(['build', ...WORKERS]);
  const dev = await runInWorker(undefined, ['node', '-e', 'console.log(`NODE_ENV=${process.env.NODE_ENV}`)']);
  assert.equal(dev.code, 0, dev.output.slice(-2000));
  assert.doesNotMatch(dev.stdout, /NODE_ENV=production/, 'the local stack must build the development stage');

  await composeOk(['build', ...WORKERS], { files: FILES, timeout: 900_000 });
  const production = await runInWorker(FILES, ['node', '-e', 'console.log(`NODE_ENV=${process.env.NODE_ENV}`)']);
  assert.equal(production.code, 0, production.output.slice(-2000));
  assert.match(production.stdout, /NODE_ENV=production/, 'the production stage must set NODE_ENV=production');
});

test('[R16] both workers start from the production image, with NODE_ENV=production, as user node', async () => {
  await composeOk(['up', '-d', ...WORKERS], { files: FILES, timeout: 600_000 });
  for (const service of WORKERS) {
    await waitFor(`${service} to start`, async () => /Worker started/.test(await logs(service)), 180_000);
    const container = await inspect(service);
    assert.equal(container.State.Running, true, `${service} is not running`);
    assert.equal(env(container).NODE_ENV, 'production', `${service} must run the production image`);
    assert.equal(container.Config.User, 'node', `${service} must run as node`);
  }
});

for (const service of WORKERS) {
  test(`[R16] ${service} from the production image refuses ALLOWED_INTERNAL_HOSTS and names the setting`, async () => {
    await withSettings(service, { ALLOWED_INTERNAL_HOSTS: 'shop' }, async (files) => {
      const result = await compose(['run', '--rm', '--no-deps', '-T', service], { files: [...files, PRODUCTION], timeout: 60_000 });
      assert.notEqual(result.code, 0, `${service} started:\n${result.output.slice(-2000)}`);
      assert.match(result.output, /ALLOWED_INTERNAL_HOSTS is not allowed when NODE_ENV is "production"/);
    });
  });
}

// Launches Chromium as the workers do, reads a page, and reports the user of each browser process.
const LAUNCH = `
import { chromium } from 'playwright';
import { readdirSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent('<p>peekaboo</p>');
const text = await page.textContent('p');
const uids = [];
for (const pid of readdirSync('/proc').filter((name) => /^\\d+$/.test(name))) {
  try {
    if (!/chrom|headless_shell/.test(readFileSync('/proc/' + pid + '/cmdline', 'utf8'))) continue;
    uids.push(Number(readFileSync('/proc/' + pid + '/status', 'utf8').match(/^Uid:\\s+(\\d+)/m)[1]));
  } catch {}
}
await browser.close();
console.log(JSON.stringify({ text, uids, user: userInfo().username, uid: userInfo().uid, nodeEnv: process.env.NODE_ENV }));
`;

test('[R17] Chromium launches in the production worker image as the unprivileged user node', async () => {
  const result = await runInWorker(FILES, ['node', '--input-type=module', '-e', LAUNCH]);
  assert.equal(result.code, 0, result.output.slice(-3000));
  const report = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(report.nodeEnv, 'production', 'this must be the production image');
  assert.equal(report.text, 'peekaboo', 'Chromium must render the page');
  assert.equal(report.user, 'node');
  assert.notEqual(report.uid, 0);
  assert.ok(report.uids.length > 0, 'no browser process was found');
  assert.ok(report.uids.every((uid) => uid === report.uid), `browser processes run as ${report.uids}, not as node (${report.uid})`);
});
