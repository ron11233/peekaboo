// Ticket #32: the production image that runs on ECS, and the DATABASE_SSL setting.
// The production image comes from tests/compose.production.yaml. The SSL tests give the database a
// certificate from a test authority, and put that authority where the image keeps the RDS bundle.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  cleanup, composeOk, down, health, inspect, logs, path, preflight, runOk, sleep, sql, waitFor,
  waitForHealth, withSettings,
} from './helpers.mjs';

const PRODUCTION = path('tests', 'compose.production.yaml');
// Where the production image keeps the RDS certificate bundle that DATABASE_SSL=verify trusts.
const BUNDLE = '/app/rds-global-bundle.pem';

const directory = mkdtempSync(join(tmpdir(), 'peekaboo-ssl-'));
after(() => rmSync(directory, { recursive: true, force: true }));
after(cleanup);

const env = (container) => Object.fromEntries(container.Config.Env.map((line) => line.split(/=(.*)/s).slice(0, 2)));

// The API must name the setting and never serve requests.
async function assertRefused(files, name, pattern = new RegExp(name)) {
  await composeOk(['up', '-d', '--no-deps', '--force-recreate', 'api'], { files });
  await waitFor(`the API to report ${name}`, async () => pattern.test(await logs('api')), 120_000);
  for (let attempt = 0; attempt < 6; attempt++) {
    assert.equal((await health()).status, 0, 'the API is serving requests');
    await sleep(500);
  }
}

// A test authority, and a certificate it signs for the host name `db`.
async function makeCertificates() {
  const file = (name) => join(directory, name);
  writeFileSync(file('ca.cnf'), '[req]\ndistinguished_name = name\nx509_extensions = ext\nprompt = no\n' +
    '[name]\nCN = Peekaboo test authority\n[ext]\nbasicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign,cRLSign\n');
  writeFileSync(file('db.ext'), 'subjectAltName = DNS:db\nbasicConstraints = CA:FALSE\n');
  await runOk('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', file('ca.cnf'),
    '-keyout', file('ca.key'), '-out', file('ca.crt')]);
  await runOk('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=db',
    '-keyout', file('db.key'), '-out', file('db.csr')]);
  await runOk('openssl', ['x509', '-req', '-in', file('db.csr'), '-CA', file('ca.crt'), '-CAkey', file('ca.key'),
    '-CAcreateserial', '-days', '2', '-extfile', file('db.ext'), '-out', file('db.crt')]);
  return { ca: readFileSync(file('ca.crt'), 'utf8'), cert: readFileSync(file('db.crt'), 'utf8'), key: readFileSync(file('db.key'), 'utf8') };
}

// An extra Compose file: PostgreSQL accepts only SSL connections over the network, with the test
// certificate; migrate and the API use DATABASE_SSL=verify and, if `trustTestCa`, find the test
// authority in place of the RDS bundle.
function sslOverride({ ca, cert, key }, { trustTestCa }) {
  const hba = 'local all all trust\nhost all all 127.0.0.1/32 trust\nhostssl all all all scram-sha-256\nhostnossl all all all reject\n';
  const app = trustTestCa
    ? `    environment:\n      DATABASE_SSL: verify\n    configs:\n      - source: test_ca\n        target: ${BUNDLE}\n`
    : '    environment:\n      DATABASE_SSL: verify\n';
  const file = join(directory, `ssl-${trustTestCa ? 'trusted' : 'untrusted'}.yaml`);
  writeFileSync(file, `services:
  db:
    configs:
      - { source: db_cert, target: /ssl/server.crt }
      - { source: db_key, target: /ssl/server.key }
      - { source: db_hba, target: /ssl/pg_hba.conf }
    # PostgreSQL wants its key owned by its own user, so copy the files in before it starts.
    entrypoint:
      - sh
      - -c
      - install -o postgres -g postgres -m 600 /ssl/server.crt /ssl/server.key /ssl/pg_hba.conf /var/run/postgresql/ && exec docker-entrypoint.sh "$$@"
      - sh
    command: [postgres, -c, ssl=on, -c, ssl_cert_file=/var/run/postgresql/server.crt, -c, ssl_key_file=/var/run/postgresql/server.key, -c, hba_file=/var/run/postgresql/pg_hba.conf]
  migrate:
    environment:
      DATABASE_SSL: verify
    configs:
      - source: test_ca
        target: ${BUNDLE}
  api:
${app}configs:
  db_cert: { content: ${JSON.stringify(cert)} }
  db_key: { content: ${JSON.stringify(key)} }
  db_hba: { content: ${JSON.stringify(hba)} }
  test_ca: { content: ${JSON.stringify(ca)} }
`);
  return file;
}

before(preflight);
// Made by the first SSL test and used by the second.
let certificates;

test('[R15][R22] without DATABASE_SSL the local stack connects without SSL, on the development image', async () => {
  await composeOk(['up', '--build', '-d']);
  await waitForHealth(200, 300_000);
  const api = env(await inspect('api'));
  assert.equal(api.DATABASE_SSL, undefined);
  assert.notEqual(api.NODE_ENV, 'production', 'Compose must build the development image');
});

test('[R17] the API refuses to start when DATABASE_SSL has another value, and names the setting', async () => {
  await withSettings('api', { DATABASE_SSL: 'require' }, (files) => assertRefused(files, 'DATABASE_SSL'));
});

test('[R13] the production image migrates an empty database and serves the API as an unprivileged user, with NODE_ENV=production', async () => {
  await down();
  const files = [path('compose.yaml'), PRODUCTION];
  await composeOk(['up', '-d', '--build', 'api'], { files });
  await waitForHealth(200, 300_000);
  assert.deepEqual(await sql("select to_regclass('public.users')"), ['users']);

  const migrate = await inspect('migrate');
  assert.equal(env(migrate).NODE_ENV, 'production', 'migrate must run from the production image');
  assert.equal(migrate.State.ExitCode, 0);

  const api = await inspect('api');
  assert.equal(env(api).NODE_ENV, 'production');
  assert.equal(api.Config.User, 'node');
  assert.ok(api.Config.Healthcheck?.Test?.length, 'the image must have a health check');
  await waitFor('the image health check to pass', async () => (await inspect('api')).State.Health?.Status === 'healthy', 120_000);
});

test('[R13] the production image has no test controls: /test/me is 404 while /health is 200', async () => {
  assert.equal((await health()).status, 200);
  const response = await fetch('http://127.0.0.1:3000/test/me', { signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 404);
});

test('[R14] the production image refuses to start with TEST_MODE=true', async () => {
  await withSettings('api', { TEST_MODE: 'true' }, (files) =>
    assertRefused([...files, PRODUCTION], 'TEST_MODE', /TEST_MODE is not allowed when NODE_ENV is "production"/));
});

test('[R16] with DATABASE_SSL=verify, migrate and the API connect over SSL to a server whose certificate the bundle trusts', async () => {
  certificates = await makeCertificates();
  const files = [path('compose.yaml'), PRODUCTION, sslOverride(certificates, { trustTestCa: true })];
  await composeOk(['up', '-d', '--build', 'db', 'migrate', 'api'], { files });
  await waitForHealth(200, 300_000);
  assert.equal((await inspect('migrate')).State.ExitCode, 0);
  // The server rejects every connection without SSL over the network, so this also proves SSL is used.
  const ssl = await waitFor('an SSL connection from the API', async () => {
    await health();
    const rows = await sql('select s.ssl from pg_stat_ssl s join pg_stat_activity a using (pid) where a.client_addr is not null');
    return rows.length ? rows : null;
  });
  assert.ok(ssl.every((value) => value === 't'), `connections without SSL: ${ssl}`);
});

test('[R16] with DATABASE_SSL=verify, the API refuses a server certificate that the RDS bundle in the image does not trust', async () => {
  assert.ok(certificates, 'the previous test must have made the certificates');
  const files = [path('compose.yaml'), PRODUCTION, sslOverride(certificates, { trustTestCa: false })];
  await assertRefused(files, 'a certificate error', /self[- ]signed|unable to (get|verify)|local issuer/i);
  const bundle = await composeOk(['exec', '-T', 'api', 'sh', '-c', `grep -c 'BEGIN CERTIFICATE' ${BUNDLE}`], { files });
  assert.ok(Number(bundle.stdout.trim()) > 1, 'the image must hold the RDS certificate bundle');
});
