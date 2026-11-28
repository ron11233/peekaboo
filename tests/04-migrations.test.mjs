// Database schema, migrations and data that survives restarts.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, test } from 'node:test';
import {
  SERVER, cleanEnv, cleanup, compose, composeOk, down, health, inspect, logs, path, run, runOk, sql,
  trySql, up, waitForHealth, withTempFile,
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
const insertUser = (subject, email) =>
  trySql(
    `insert into users (id, google_subject, email, created_at)
     values (gen_random_uuid(), ${subject}, ${email}, now())`,
  );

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

test('[R3][R9] migrations create only the users table and the migration history', async () => {
  await freshStack();
  assert.deepEqual(await tables(), ['migrations', 'users']);
  assert.ok((await appliedMigrations()).length >= 1, 'no migration was recorded');
});

test('[R9] users has exactly id, google_subject, email and created_at, all required', async () => {
  await freshStack();
  const columns = await sql(
    `select column_name, data_type, is_nullable from information_schema.columns
     where table_name = 'users' order by column_name`,
  );
  const byName = Object.fromEntries(columns.map((row) => [row.split('|')[0], row.split('|').slice(1)]));
  assert.deepEqual(Object.keys(byName), ['created_at', 'email', 'google_subject', 'id']);
  assert.equal(byName.id[0], 'uuid');
  assert.match(byName.google_subject[0], /text|character varying/);
  assert.match(byName.email[0], /text|character varying/);
  assert.match(byName.created_at[0], /^timestamp/);
  for (const [name, [, nullable]] of Object.entries(byName)) {
    assert.equal(nullable, 'NO', `${name} accepts null`);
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
  assert.equal((await insertUser("'subject-1'", "'same@example.com'")).code, 0);
  const duplicate = await insertUser("'subject-1'", "'other@example.com'");
  assert.notEqual(duplicate.code, 0, 'a duplicate google_subject was accepted');
  assert.match(duplicate.output, /duplicate key/);
  assert.equal((await insertUser("'subject-2'", "'same@example.com'")).code, 0);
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
  assert.equal((await insertUser("'keep-me'", "'keep@example.com'")).code, 0);
  await down({ volumes: false });
  await up();
  assert.deepEqual(await sql('select google_subject from users'), ['keep-me']);
});

test('[R15][R3] `down -v` wipes the data, and the users table is created again', async () => {
  await freshStack();
  const before = await appliedMigrations();
  assert.equal((await insertUser("'wipe-me'", "'wipe@example.com'")).code, 0);
  await down();
  await up();
  assert.deepEqual(await sql('select count(*) from users'), ['0']);
  assert.deepEqual(
    (await appliedMigrations()).map((row) => row.split('|')[2]),
    before.map((row) => row.split('|')[2]),
  );
});

test('[R8] synchronize is off: restarting does not recreate a dropped table', async () => {
  await freshStack();
  await sql('drop table users');
  await composeOk(['restart', 'api']);
  await waitForHealth(200);
  assert.deepEqual(await tables(), ['migrations']);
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
