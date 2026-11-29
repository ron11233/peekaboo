// Database schema, migrations and data that survives restarts.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, test } from 'node:test';
import {
  SERVER, cleanEnv, cleanup, compose, composeOk, down, health, inspect, logs, path, run, runOk, sql,
  up, waitForHealth, withTempFile,
} from './helpers.mjs';

after(cleanup);

// A stack built from an empty database.
async function freshStack() {
  await down();
  await up();
}

const appliedMigrations = () => sql('select id, timestamp, name from migrations order by id');
const tables = () =>
  sql("select table_name from information_schema.tables where table_schema = 'public' order by 1");
// Data in a table of the test's own, so that new columns on users cannot break these tests.
const writeData = () =>
  sql("create table zz_data_probe (value text); insert into zz_data_probe values ('keep-me')");

// A throwaway migration, newer than any real one.
function probeMigration(body) {
  const name = 'ZzTestProbe9999999999999';
  return {
    name,
    file: path('server', 'src', 'migrations', '9999999999999-ZzTestProbe.ts'),
    source: `import { MigrationInterface, QueryRunner } from 'typeorm';

export class ${name} implements MigrationInterface {
  name = '${name}';

  async up(queryRunner: QueryRunner): Promise<void> {
    ${body}
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS test_probe');
  }
}
`,
  };
}

// The migrations folder must already exist: the probe is added next to the real migrations.
async function withNewMigration(body, test) {
  assert.ok(existsSync(path('server', 'src', 'migrations')), 'server/src/migrations is missing');
  const probe = probeMigration(body);
  return withTempFile(probe.file, probe.source, () => test(probe));
}

test('[R3][R9] migrations create the users table and the migration history', async () => {
  await freshStack();
  const present = await tables();
  for (const name of ['migrations', 'users']) {
    assert.ok(present.includes(name), `the ${name} table is missing`);
  }
  assert.ok((await appliedMigrations()).length >= 1, 'no migration was recorded');
});

test('[R9] users has id, google_subject, email and created_at, all required', async () => {
  await freshStack();
  const columns = await sql(
    `select column_name, data_type, is_nullable from information_schema.columns
     where table_name = 'users' order by column_name`,
  );
  const byName = Object.fromEntries(columns.map((row) => [row.split('|')[0], row.split('|').slice(1)]));
  const required = ['created_at', 'email', 'google_subject', 'id'];
  for (const name of required) {
    assert.ok(byName[name], `the ${name} column is missing`);
  }
  assert.equal(byName.id[0], 'uuid');
  assert.match(byName.google_subject[0], /text|character varying/);
  assert.match(byName.email[0], /text|character varying/);
  assert.match(byName.created_at[0], /^timestamp/);
  for (const name of required) {
    assert.equal(byName[name][1], 'NO', `${name} accepts null`);
  }
});

test('[R9] id is the primary key', async () => {
  await freshStack();
  const key = await sql(
    `select a.attname from pg_index i
     join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
     where i.indrelid = 'users'::regclass and i.indisprimary`,
  );
  assert.deepEqual(key, ['id']);
});

test('[R9] google_subject is unique, but two accounts may share an email', async () => {
  await freshStack();
  // The columns of every unique index that covers all rows.
  const unique = await sql(
    `select string_agg(a.attname, ',') from pg_index i
     join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
     where i.indrelid = 'users'::regclass and i.indisunique and i.indpred is null
     group by i.indexrelid`,
  );
  assert.ok(unique.includes('google_subject'), 'google_subject is not unique');
  assert.ok(!unique.includes('email'), 'email must not be unique');
});

test('[R3] after a restart, no migration runs twice', async () => {
  await freshStack();
  const before = await appliedMigrations();
  await down({ volumes: false });
  await up();
  assert.deepEqual(await appliedMigrations(), before);
  assert.match(await logs('migrate'), /No migrations are pending/i);
  assert.equal((await inspect('migrate')).State.ExitCode, 0);
});

test('[R15] data is kept across `docker compose down`', async () => {
  await freshStack();
  await writeData();
  await down({ volumes: false });
  await up();
  assert.deepEqual(await sql('select value from zz_data_probe'), ['keep-me']);
});

test('[R15][R3] `down -v` wipes the data, and the users table is created again', async () => {
  await freshStack();
  const before = await appliedMigrations();
  await writeData();
  await down();
  await up();
  assert.deepEqual(await sql("select to_regclass('public.zz_data_probe') is null"), ['t']);
  assert.deepEqual(await sql("select to_regclass('public.users')"), ['users']);
  assert.deepEqual(
    (await appliedMigrations()).map((row) => row.split('|')[2]),
    before.map((row) => row.split('|')[2]),
  );
});

test('[R8] synchronize is off: restarting does not recreate a dropped table', async () => {
  await freshStack();
  // Cascade, for tables that refer to users.
  await sql('drop table users cascade');
  await composeOk(['restart', 'api']);
  await waitForHealth(200);
  const present = await tables();
  assert.ok(present.includes('migrations'), 'the migration history is missing');
  assert.ok(!present.includes('users'), 'the dropped table was created again');
});

test('[R20] a new migration is applied by running the command again', async () => {
  await freshStack();
  await withNewMigration("await queryRunner.query('CREATE TABLE test_probe (id int)');", async (probe) => {
    await composeOk(['up', '--build', '-d']);
    await waitForHealth(200);
    assert.ok((await tables()).includes('test_probe'), 'the new migration did not run');
    assert.ok((await appliedMigrations()).some((row) => row.endsWith(probe.name)));
  });
  await down();
});

test('[R5] a failing migration stops the API from starting and leaves no partial change', async () => {
  await down();
  const body = `await queryRunner.query('CREATE TABLE test_probe (id int)');
    throw new Error('deliberate migration failure');`;
  await withNewMigration(body, async (probe) => {
    const result = await compose(['up', '--build', '-d']);
    assert.notEqual(result.code, 0, 'the command reported success');
    assert.notEqual((await inspect('migrate')).State.ExitCode, 0);
    assert.notEqual((await inspect('api')).State.Status, 'running', 'the API started anyway');
    assert.equal((await health()).status, 0, 'something answers on port 3000');
    assert.match(await logs('migrate'), /deliberate migration failure/);
    assert.ok(!(await tables()).includes('test_probe'), 'a partial change was kept');
    assert.ok(!(await appliedMigrations()).some((row) => row.endsWith(probe.name)));
  });
  await down();
});

// Generating runs on the developer's machine against the running database.
const hostSettings = {
  DATABASE_HOST: '127.0.0.1',
  DATABASE_PORT: '5432',
  DATABASE_USER: 'peekaboo',
  DATABASE_PASSWORD: 'peekaboo',
  DATABASE_NAME: 'peekaboo',
};
const generateCheck = () =>
  run('npm', ['run', 'migration:generate', '--', 'src/migrations/ZzCheck', '--check'], {
    cwd: SERVER,
    env: { ...cleanEnv(), ...hostSettings },
  });

test('[R8] on the host, TypeORM finds no difference between the entities and the migrated schema', async () => {
  await freshStack();
  await runOk('npm', ['ci'], { cwd: SERVER });
  const result = await generateCheck();
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /No changes in database schema/i);
});

test('[R8] on the host, TypeORM detects a schema difference in the running database', async () => {
  await freshStack();
  await runOk('npm', ['ci'], { cwd: SERVER });
  await sql('alter table users drop column email');
  const result = await generateCheck();
  assert.notEqual(result.code, 0, 'the difference was not detected');
  assert.match(result.output, /email/);
});
