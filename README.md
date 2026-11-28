# Peekaboo

A service that watches parts of public web pages and tells you when they change. See [docs/SPEC.md](docs/SPEC.md).

## Run it

```sh
docker compose up --build --watch
```

This starts PostgreSQL, applies new migrations, then starts the API:

```sh
curl http://localhost:3000/health
```

It returns 200 if the API reaches the database within 3 seconds, otherwise 503. While the database is unreachable or rejects the login, the API keeps running and retrying, so look for the reason in its logs.

Editing a file in `server/src` restarts the API. Running the command again starts from the files on your disk. Keep `--build`: without it, starting the stack puts the API back on the source of the last build, even during a running watch. A changed `package-lock.json` rebuilds it. The API (port 3000) and PostgreSQL (port 5432) accept connections from this machine only.

## One-time setup (macOS with Colima)

1. Start Colima: `colima start`
2. Install Compose: `brew install docker-compose`
3. Let `docker compose` find it by adding this entry to `~/.docker/config.json`:

   ```json
   "cliPluginsExtraDirs": ["/opt/homebrew/lib/docker/cli-plugins"]
   ```

4. To type check, build or generate migrations, install Node 24 (for example from [nodejs.org](https://nodejs.org/en/download)).

## Settings

The defaults work without any setup. To change the database user, password or name, create a `.env` file next to `compose.yaml` (Git ignores it):

```sh
DATABASE_USER=peekaboo
DATABASE_PASSWORD=peekaboo
DATABASE_NAME=peekaboo
```

PostgreSQL reads these only when it creates the database, so [wipe the data](#data) after changing them.

The default password is a dummy for local use. Never reuse it in the cloud.

The API refuses to start if `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_USER`, `DATABASE_PASSWORD` or `DATABASE_NAME` is missing or invalid.

## Migrations

The schema changes only through migrations. To make one:

1. Change the entities in `server/src`.
2. With the service running, generate the migration from your machine. Use your own values if you have a `.env` file.

   ```sh
   cd server
   npm ci
   DATABASE_HOST=localhost DATABASE_PORT=5432 DATABASE_USER=peekaboo \
   DATABASE_PASSWORD=peekaboo DATABASE_NAME=peekaboo \
   npm run migration:generate -- src/migrations/DescribeTheChange
   ```

3. Review the generated file.
4. Run `docker compose up --build --watch` again to apply it.

## Checks

```sh
cd server
npm ci
npm run typecheck
npm run build
```

## Tests

From the repo root, with Node 24:

```sh
node --test --test-concurrency=1 "tests/*.test.mjs"
```

Stop the service first and move any `.env` file aside. The tests use ports 3000 and 5432 and their own database, so your data is kept.

## Data

Data survives `docker compose down`. To wipe it:

```sh
docker compose down -v
```
