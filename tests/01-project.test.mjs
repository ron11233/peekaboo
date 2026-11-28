// Project layout, tools, versions, Compose file and documentation. Nothing is started.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { composeConfig, path, read, readJson, run, runOk } from './helpers.mjs';

test('[R4] `docker compose` is available and uses Colima', async () => {
  await runOk('docker', ['compose', 'version']);
  const { stdout } = await runOk('docker', ['context', 'show']);
  assert.equal(stdout.trim(), 'colima');
});

test('[R17] compose.yaml and README.md are at the repo root', () => {
  assert.ok(existsSync(path('compose.yaml')), 'compose.yaml is missing');
  assert.ok(existsSync(path('README.md')), 'README.md is missing');
});

test('[R6][R23] Compose defines exactly the database, migration and API services', async () => {
  const { services } = await composeConfig();
  assert.deepEqual(Object.keys(services).sort(), ['api', 'db', 'migrate']);
});

test('[R5] migrations wait for a healthy database, and the API waits for successful migrations', async () => {
  const { services } = await composeConfig();
  assert.ok(services.db.healthcheck, 'db has no healthcheck');
  assert.equal(services.migrate.depends_on?.db?.condition, 'service_healthy');
  assert.equal(services.api.depends_on?.migrate?.condition, 'service_completed_successfully');
});

test('[R18] ports 3000 and 5432 are published on localhost only', async () => {
  const { services } = await composeConfig();
  const published = (service) =>
    (services[service].ports ?? []).map((p) => `${p.host_ip}:${p.published}:${p.target}`);
  assert.deepEqual(published('api'), ['127.0.0.1:3000:3000']);
  assert.deepEqual(published('db'), ['127.0.0.1:5432:5432']);
  assert.deepEqual(published('migrate'), []);
});

test('[R12] the API source is copied into the container by Compose watch, not mounted', async () => {
  const { services } = await composeConfig();
  const rules = services.api.develop?.watch ?? [];
  assert.ok(rules.some((rule) => rule.action.startsWith('sync')), 'api has no sync watch rule');
  const mounted = (services.api.volumes ?? []).filter((volume) => volume.type === 'bind');
  assert.deepEqual(mounted, [], 'the source must not be bind mounted');
});

test('[R10] server/ is a NestJS and TypeScript project', () => {
  const pkg = readJson('server', 'package.json');
  assert.ok(pkg.dependencies?.['@nestjs/core'], '@nestjs/core is not a dependency');
  assert.ok(pkg.devDependencies?.typescript, 'typescript is not a dev dependency');
  assert.ok(existsSync(path('server', 'tsconfig.json')), 'tsconfig.json is missing');
  assert.ok(existsSync(path('server', 'src', 'main.ts')), 'src/main.ts is missing');
  assert.ok(!existsSync(path('package.json')), 'there must be no second project at the root');
});

test('[R7][R11] TypeORM is used through @nestjs/typeorm, and health uses @nestjs/terminus', () => {
  const { dependencies = {} } = readJson('server', 'package.json');
  for (const name of ['@nestjs/typeorm', 'typeorm', 'pg', '@nestjs/terminus']) {
    assert.ok(dependencies[name], `${name} is not a dependency`);
  }
});

test('[R16] Node 24 and PostgreSQL 18 are pinned in the project', async () => {
  const pkg = readJson('server', 'package.json');
  assert.match(pkg.engines?.node ?? '', /24/, 'package.json engines.node does not pin Node 24');
  assert.match(read('server', 'Dockerfile'), /^FROM node:24/m);
  const { services } = await composeConfig();
  assert.match(services.db.image, /^postgres:18/);
});

test('[R16] npm is the package manager, with stable NestJS and TypeORM fixed by the lock file', () => {
  assert.ok(existsSync(path('server', 'package-lock.json')), 'package-lock.json is missing');
  for (const other of ['yarn.lock', 'pnpm-lock.yaml', 'bun.lockb']) {
    assert.ok(!existsSync(path('server', other)), `${other} must not exist`);
  }
  const { packages } = readJson('server', 'package-lock.json');
  for (const name of ['@nestjs/core', '@nestjs/typeorm', '@nestjs/terminus', 'typeorm']) {
    const version = packages[`node_modules/${name}`]?.version;
    assert.match(version ?? '', /^\d+\.\d+\.\d+$/, `${name} is not locked to a stable version`);
  }
});

test('[R16] this machine runs Node 24', () => {
  assert.equal(process.versions.node.split('.')[0], '24', `found Node ${process.versions.node}`);
});

test('[R19] Git ignores .env, installed packages and build output', async () => {
  for (const file of ['.env', 'server/node_modules/pkg/index.js', 'server/dist/main.js']) {
    const { code } = await run('git', ['check-ignore', '-q', '--no-index', file]);
    assert.equal(code, 0, `${file} is not ignored`);
  }
});

test('[R19] Git does not ignore source files, the lock file or migrations', async () => {
  const files = ['server/package-lock.json', 'server/src/main.ts', 'server/src/migrations/1-Example.ts'];
  assert.ok(existsSync(path('.gitignore')), '.gitignore is missing');
  for (const file of files) {
    const { code } = await run('git', ['check-ignore', '-q', '--no-index', file]);
    assert.equal(code, 1, `${file} must not be ignored`);
  }
});

const readmeFacts = {
  'the one start command': /docker compose up --build --watch/,
  'installing Compose': /brew install docker-compose/,
  'the ~/.docker/config.json entry': /\.docker\/config\.json[\s\S]*cliPluginsExtraDirs|cliPluginsExtraDirs[\s\S]*\.docker\/config\.json/,
  'the health request': /localhost:3000\/health|127\.0\.0\.1:3000\/health/,
  'generating migrations': /npm run migration:generate/,
  'wiping data': /docker compose down -v/,
  'overriding settings with .env': /\.env\b/,
  'needing Node 24': /Node(\.js)? 24/i,
};

for (const [fact, pattern] of Object.entries(readmeFacts)) {
  test(`[R21] README documents ${fact}`, () => {
    assert.match(read('README.md'), pattern);
  });
}
