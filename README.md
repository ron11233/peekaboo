# Peekaboo

A service that watches parts of public web pages and tells you when they change. See [docs/SPEC.md](docs/SPEC.md).

## Run it

You need Docker Compose 5.8.1 or newer; check with `docker compose version`. The project is tested with 5.8.1. With 2.38.2, tests on GitHub showed that a new migration may not be applied and the API may run code that differs from your disk. Versions in between haven't been tried.

First [get a LocalStack token](#localstack-token). Then:

```sh
docker compose up --build --watch --force-recreate
```

This starts PostgreSQL and a local queue (LocalStack), applies new migrations, then starts the API:

```sh
curl http://localhost:3000/health
```

It returns 200 if the API reaches the database within 3 seconds, otherwise 503. An API that starts while the database is unreachable or rejects the login keeps retrying and accepts no requests until it connects, so look for the reason in its logs.

Editing a file in `server/src` restarts the API. A changed `package-lock.json` rebuilds it. The API (port 3000), PostgreSQL (port 5432) and the queue (port 4566) accept connections from this machine only.

Always start with the whole command:

- `--build` builds the images from the files on your disk.
- `--force-recreate` replaces the containers. Without it, Compose may reuse an API container that still holds files copied in by an earlier watch, so it runs code that differs from your disk, and `/health` still returns 200. The database and queue containers are replaced too; [the database's data](#data) is kept.

## One-time setup (macOS with Colima)

1. Start Colima: `colima start`
2. Install Compose: `brew install docker-compose`
3. Let `docker compose` find it by adding this entry to `~/.docker/config.json`:

   ```json
   "cliPluginsExtraDirs": ["/opt/homebrew/lib/docker/cli-plugins"]
   ```

4. To type check, build, test or generate migrations, install Node 24 (for example from [nodejs.org](https://nodejs.org/en/download)).

## LocalStack token

The local queue is [LocalStack](https://www.localstack.cloud), which needs an account and an auth token. This project uses the free non-commercial plan (Hobby), so it needs another plan if it turns commercial.

1. Sign up at [app.localstack.cloud](https://app.localstack.cloud) and copy your developer auth token.
2. Add it to `~/.zshrc`, then open a new terminal:

   ```sh
   export LOCALSTACK_AUTH_TOKEN=your-token
   ```

Every program started from that shell can read the token. Never commit it, and don't share the output of `docker compose config` or `docker inspect`, which include it.

Without a valid token the start command stops, and the `localstack` log says `License activation failed!` with the reason.

## Local queue

The queue speaks the Amazon SQS API at `http://localhost:4566`, in region `us-east-1`, with the dummy access key `test` and secret key `test`. No queues are created at startup, and queues and messages are lost when LocalStack restarts. Queue URLs it returns use the host name `localhost.localstack.cloud`; with the AWS SDK for JavaScript, set `useQueueUrlAsEndpoint: false` to keep calling `localhost`.

## Sign-in

A visitor sends a Google identity token and gets the service's own tokens:

| Request | Body | Answer (200) |
|---|---|---|
| `POST /auth/google` | `{ "idToken": "..." }` | `{ "accessToken": "...", "refreshToken": "..." }` |
| `POST /auth/refresh` | `{ "refreshToken": "..." }` | `{ "accessToken": "..." }` |

- The access token lasts 15 minutes and is sent as `Authorization: Bearer <token>`.
- The refresh token lasts 30 days from sign-in. Using it doesn't move that date, and there is no sign-out yet.
- A missing, empty or non-text field gets 400. A refused token gets 401, and 503 means that Google couldn't be reached to check it. The reason is only in the API's logs.
- A route is open unless `@UseGuards(AccessTokenGuard)` is added to it. Any module can use the guard without importing `AuthModule`; only `AppModule` calls `AuthModule.register()`.

Google is checked for real, so signing in locally needs your own [Google client ID](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid) in `GOOGLE_CLIENT_ID` and an identity token issued for it.

## Watches

A signed-in User creates a Watch and reads it back. Both routes need `Authorization: Bearer <access token>`.

| Request | Body | Answer |
|---|---|---|
| `POST /watches` | `{ "pageAddress": "...", "selector": "...", "alternativeSelectors": ["...", ...] }` | 201 `{ "id": "<uuid>" }` |
| `GET /watches/<id>` | none | 200 `{ "id": "<uuid>", "status": "pending", "observedValue": null }` |

- A new Watch is Pending, and `observedValue` is `null` until it has been read.
- `pageAddress` and `selector` must be non-empty text, and `alternativeSelectors` a list of non-empty text; the list may be empty. Otherwise 400, with a message that names the field. Extra fields are ignored. Only the shape is checked, not whether the address is allowed.
- A missing or invalid access token gets 401. A User only sees their own Watches: another User's Watch, an unknown ID and an ID that is not a UUID all get the same 404.

## Settings

The defaults work without any setup. To change the database user, password or name, create a `.env` file next to `compose.yaml` (Git ignores it):

```sh
DATABASE_USER=peekaboo
DATABASE_PASSWORD=peekaboo
DATABASE_NAME=peekaboo
```

PostgreSQL reads these only when it creates the database, so [wipe the data](#data) after changing them.

The same file can set the API's sign-in settings:

```sh
AUTH_TOKEN_SECRET=at-least-32-random-characters-of-your-own
GOOGLE_CLIENT_ID=your-id.apps.googleusercontent.com
```

`AUTH_TOKEN_SECRET` signs the access tokens, so changing it makes the issued ones invalid. Restart with the whole start command after changing either.

The default password, secret and client ID are dummies for local use. Never reuse them in the cloud.

The API refuses to start if `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_USER`, `DATABASE_PASSWORD`, `DATABASE_NAME`, `AUTH_TOKEN_SECRET` or `GOOGLE_CLIENT_ID` is missing or invalid. The migration step needs only the database settings.

### Test mode

`TEST_MODE=true` is for automated tests only: it replaces Google with a fake, so **anyone can sign in as anyone**, and adds the route `GET /test/me`. The API logs a warning when it is on. It accepts only `true` or unset, and refuses to start with test mode when `NODE_ENV` is `production`. Compose doesn't pass it to the API. A deployment must set `NODE_ENV=production` and never set `TEST_MODE`.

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
4. Stop the service and run `docker compose up --build --watch --force-recreate` again to apply it.

## Checks

```sh
cd server
npm ci
npm run typecheck
npm run build
```

## Tests

From the repo root, with Node 24 and the [LocalStack token](#localstack-token):

```sh
npm ci
node --test --test-concurrency=1 "tests/*.test.mjs"
```

Stop the service first and move any `.env` file aside. The tests use ports 3000, 5432 and 4566 and their own database, so your data is kept. They start the whole service and call it from outside the containers. They also need `openssl` and internet access, to check that the real Google check refuses tokens. A full run takes about 25 minutes.

## CI

GitHub Actions runs the type check, the build and all tests on a pull request, when it is opened and on each push to it ([workflow](.github/workflows/tests.yml)). A pull request that changes only Markdown files, `docs/` or `.claude/` is skipped. Nothing runs after a merge; to test a branch such as `main`, start the workflow by hand with `gh workflow run tests.yml --ref main`. A newer run for the same pull request or branch cancels the one in progress.

The tests run in three groups at the same time, each on its own machine, so a run shows three checks and all of them must pass. The workflow lists the files of groups 1 and 2; group 3 runs every other file, including new ones. Each group is limited to 45 minutes.

The workflow reads a LocalStack CI token from the repository secret `LOCALSTACK_AUTH_TOKEN`.

## Data

Data survives `docker compose down`. To wipe it:

```sh
docker compose down -v
```
