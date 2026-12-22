# Peekaboo

A service that watches parts of public web pages and tells you when they change. See [docs/SPEC.md](docs/SPEC.md).

## Run it

You need Docker Compose 5.8.1 or newer; check with `docker compose version`. The project is tested with 5.8.1. With 2.38.2, tests on GitHub showed that a new migration may not be applied and the API may run code that differs from your disk. Versions in between haven't been tried.

First [get a LocalStack token](#localstack-token). Then:

```sh
docker compose up --build --watch --force-recreate
```

This starts PostgreSQL, a local queue (LocalStack) and a [fake inbox](#alerts), applies new migrations, then starts the API, the worker, the [scheduler and check workers](#scheduler-and-check-workers) and the [Alert sender](#alerts):

```sh
curl http://localhost:3000/health
```

It returns 200 if the API reaches the database within 3 seconds, otherwise 503. An API that starts while the database is unreachable or rejects the login keeps retrying and accepts no requests until it connects, so look for the reason in its logs.

Editing a file in `server/src` restarts the API and the worker. A changed `package-lock.json` rebuilds it. The [two workers with a browser have an image of their own](#worker) with Chromium, so the first build downloads much more and takes longer. The API (port 3000), PostgreSQL (port 5432), the queue (port 4566) and the fake inbox (port 8025) accept connections from this machine only.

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

The queue speaks the Amazon SQS API at `http://localhost:4566`, in region `us-east-1`, with the dummy access key `test` and secret key `test`. Queues and messages are lost when LocalStack restarts. The scripts in `localstack/init/ready.d` run each time LocalStack is ready and create the job queues `first-check`, `plain-check` and `browser-check` (a job that was taken and not deleted comes back after 2 minutes) and their [dead-letter queues](#jobs-set-aside). LocalStack counts as healthy, and the API and worker start, only once they are done. Queue URLs it returns use the host name `localhost.localstack.cloud`; with the AWS SDK for JavaScript, set `useQueueUrlAsEndpoint: false` to keep calling `localhost`.

## Jobs set aside

An error of our own (for example the database refuses a save) saves nothing and does not count against the Watch. The job stays on its queue and comes back after 2 minutes. It is delivered 4 times in all; about 8 minutes after the first, the queue moves it to `first-check-dead`, `plain-check-dead` or `browser-check-dead`. A worker that stops while holding a job uses up one delivery. A second look is a message of its own, with 4 deliveries of its own.

A page problem is not an error of our own. While a page is requested and downloaded, only a failed request, a broken download and the 30-second limit are the page's; any other error is ours (`isPageProblem` in `server/src/first-check/fetch-errors.ts`).

A job set aside is kept for 14 days, locally only until LocalStack restarts, and nothing sends it again. Its execution stays `queued` or `running` until the [clean-up](#clean-up) removes it. A scheduled Watch stays Active and is checked at the next interval, the execution the scheduler planned when it sent this one. After a first Check the Watch stays Pending, with no value and no reason. To count the jobs set aside (use `plain-check-dead` or `browser-check-dead` for the other queues):

```sh
docker compose exec localstack awslocal sqs get-queue-attributes --queue-url http://localhost:4566/000000000000/first-check-dead --attribute-names ApproximateNumberOfMessages
```

## Worker

The worker takes the first Checks. It is a container with no port, whose image (`server/Dockerfile.worker`: Debian with Node 24 and the headless Chromium of Playwright) it shares with the [`browser-check-worker`](#scheduler-and-check-workers). The other services keep the Alpine image of `server/Dockerfile`. It runs `npm run start:worker:dev` (with watch, like the API); `server/src/worker.ts` is its entry point. The image's `production` stage, which runs on AWS, holds only the built code and runs `node dist/worker.js` or `node dist/browser-check-worker.js` with `NODE_ENV=production`; Compose builds the `dev` stage. On SIGTERM it finishes the job it is handling and exits; Docker kills it if that takes more than 10 seconds, and the job then comes back. For the signal to reach it in Debian, whose shell does not pass it on, the script uses `exec` and `--no-shell`. See the log with `docker compose logs worker`. "Handle one job" is `JobWorkerService.handle` with the `first-check` task (`server/src/tasks/first-check.task.ts`), apart from the polling loop.

The browser starts when a page first needs it and stays running; one that has died is started again, and SIGTERM closes it after the current job. Each read gets a new browser context. After `BROWSER_RESTART_AFTER_PAGES` reads, failed ones too, the browser is closed between reads and the next read starts a new one. This holds for the worker and the `browser-check-worker`, each counting its own reads. The setting is a whole number of at least 1, 100 if unset; both refuse to start on any other value, an empty one too. `compose.yaml` does not set it. To change the Chromium version, change the pinned `playwright` version and rebuild.

**Risk to settle before any public deployment:** Chromium runs as the unprivileged user `node`, but with its sandbox off. A browser flaw that a watched page exploits would expose the container of either browser worker, including its database password. The [address check](#internal-addresses) does not contain a compromised browser.

## Internal addresses

Only public internet addresses are read, on any port; the ranges are in `server/src/network/address-guard.ts`. Create Watch refuses a [non-public address](#watches), and every connection is checked again when a page is read, so that neither a redirect nor a changed DNS answer gets through:

- Plain reading looks the name up as it connects, on every redirect step, and connects only to what it checked. A name with any non-public address is refused.
- Each of the two browser workers has a small proxy of its own (`server/src/network/browser-proxy.ts`), listening on `127.0.0.1` on a random port. The browser sends everything through it, `localhost` included, and the proxy applies the same check. WebRTC is limited to what goes through the proxy.
- A refused page, redirects included, is `address_not_allowed`. A refused part of a page (script, image, `fetch`, WebSocket) is blocked and the page is still read.

**How a name is looked up.** Node's own lookup has only two threads for slow names, shared with the database and the queue, and cannot be cancelled. So the check asks DNS first, in a way that uses no thread, and gives that up after 3 seconds (a question unanswered after 1 is asked again). Names that DNS gives addresses for therefore wait for no other name.

- A name that DNS gives no address for (unknown, a failure or no answer in time) goes on to Node's lookup, which also reads the hosts file. These run one at a time, and one that has waited 5 seconds for its turn is given up. So while names that are slow or unknown keep arriving, a name that only the hosts file knows may be accepted by Create Watch (which waits at most 5 seconds); reading it still checks it.
- `localhost` and names under it are refused without a lookup.
- For a name that is both in DNS and in the hosts file, DNS counts.
- Every address of a name is checked, and a connection then gets only those of a kind the machine has: on one without IPv6, as the Compose containers are, no IPv6 address.

`ALLOWED_INTERNAL_HOSTS` is for tests only: a comma-separated list of host names (any letter case) that are not checked, on any port. It is unset by default, and `compose.yaml` does not set it; the tests add their fake shops with it (`tests/compose.fake-shop.yaml`). The API, the worker and both check workers log a warning when it is set, and refuse to start if it is set while `NODE_ENV` is `production`.

So locally a Watch can't read a page on your own machine or network unless you add its host name to `ALLOWED_INTERNAL_HOSTS` in the `environment` of those four services. Watches made before the check are kept; their next Checks fail with `address_not_allowed`.

## Scheduler and check workers

Checks run as jobs of a job scheduler (`server/src/jobs`, see [ADR 0002](docs/adr/0002-checks-as-jobs-of-a-job-scheduler.md)):

- A **job** (table `jobs`) is work to do: its task (`first-check` or `page-check`), its parameters (`{"watchId"}`), its interval in minutes (`null` for a one-off job), the queue it runs on, and a rate-limit key (the website, see [pacing](#pacing)). Its status is `active`, `done` (a one-off job that ran) or `failed` (it failed for good). `last_run_at` is the due time of the newest result it recorded.
- An **execution** (table `job_executions`) is one run of a job at a due time (`scheduled_at`): `pending` (planned), `queued` (sent), `running`, `retrying` (failed, planned again), `succeeded`, `failed` or `skipped`, with its `attempt`, the worker that ran it, the error and the times. A job has at most one planned execution (`pending` or `retrying`).
- A **task** is the code that runs an execution (`server/src/tasks`). The worker pool of each queue (`server/src/jobs/job-worker.service.ts`) is generic: it loads the execution and its job, hands it to its task, and records the outcome. A new kind of job is a new task, with nothing to change in the scheduler or the pools.

Creating a Watch makes a one-off `first-check` job and sends its execution at once. Confirming it makes a recurring `page-check` job every 15 minutes, on `browser-check` for a Watch whose [reading method](#watches) is `browser` and on `plain-check` otherwise. Deleting a Watch deletes its jobs and their executions. Three more containers with no port run them, all run by the start command: `scheduler` and `check-worker` from the same image as the API, and `browser-check-worker` from the same image as the worker.

- The `scheduler` wakes at the start of each minute and calls `SchedulerService.runOnce`. A run claims the current calendar minute in the one-row table `scheduler_runs` (database time), so only one run per minute proceeds. It then sends each execution that is planned and due within the look-ahead, of an active job, to its job's queue as `{"executionId","attempt"}`, oldest first, in batches of 10 (rows locked by someone else are skipped). The message is delayed until the due time; SQS holds it meanwhile. The execution becomes `queued`, and for a recurring job the next one is planned at the due time plus 15 minutes, or at the first slot of that 15-minute grid after now. An execution that could not be sent stays planned for the next minute. [Each website gets at most 60 jobs per run](#pacing). When every send to one queue in a batch fails, even if that was a single job, that queue is broken: its executions are left out of the later batches of the run, and the other queues are still filled. A send can take 5 seconds to fail, so 10 of them can outlast the database's [30-second limit](#duplicate-and-late-jobs), which frees the locks and ends the run. While due executions of more than one queue wait, the scheduler keeps its transaction busy instead, and the locks of a batch can then last about 50 seconds. On SIGTERM it finishes the current batch and exits.
- <a id="look-ahead"></a>**Look-ahead.** `SCHEDULER_LOOKAHEAD_SECONDS` is how far ahead a run sends: whole seconds from 0 to 840, 300 (5 minutes) if unset; the scheduler refuses to start on any other value. A job therefore reaches its queue a few minutes early and is delivered at its due time, even if a run is late or slow. 0 sends only what is already due. SQS delays a message at most 15 minutes, so a delay, [pacing](#pacing) included, is capped at that.
- The `check-worker` (`npm run start:check-worker`, entry point `server/src/check-worker.ts`) takes `plain-check` jobs one at a time and reads the page with a plain request, [as the worker first does](#watches).
- The `browser-check-worker` (`npm run start:browser-check-worker`, entry point `server/src/browser-check-worker.ts`) takes `browser-check` jobs one at a time and reads the page with its browser, with the same waiting rules, limits and reasons as a [first Check](#watches). A browser that crashes or cannot start is [our own error](#jobs-set-aside). On SIGTERM it finishes its job, closes the browser and exits.
- Every pool first checks the execution. A message with an invalid field is dropped with a warning. An execution that is not `queued` or `running`, or of another attempt, has already been handled and is dropped. One of a job that is not active, or that runs on another queue (a Watch never switches its reading method), is marked `skipped` with a warning, and so is a [late or outdated](#duplicate-and-late-jobs) first look. Otherwise it becomes `running`, with the worker (`host:pid`) and the time.
- Both check workers then follow the same rules (`server/src/tasks/page-check.task.ts`). If the Watch is Active and the text equals the Baseline, it records one row in `checks` with result `unchanged`, [with the Watch locked](#duplicate-and-late-jobs), and the execution `succeeded`. If the text differs, it takes a [second look](#second-look) first. If the page cannot be read, it records a [Failure](#failures-and-broken-watches), with no second look. If the Watch is gone or not Active, nothing is recorded and the job is deleted. The message is then deleted.
- <a id="pacing"></a>**Pacing.** A website is the host name of the page address, lowercase and without the port (`www.shop.com` and `shop.com` are two websites), stored in `watches.website` when the Watch is created. A run sends at most 60 jobs per website, plain and browser together; the others keep their due time and go in a later run, and the website is left out of the rest of the run while other websites carry on. The run's last log line names the websites that reached the cap. Each website gets a random start second per run, and its jobs are delayed one second apart from it, wrapping at 60 (`server/src/scheduler/pacing.ts`). The website is the job's `rate_limit_key`. A Watch with no website, which only a row written by hand has, counts as a website of its own page address. Only the scheduler paces: first Checks, second looks and jobs that come back are not paced. `SCHEDULER_SPREAD_DELAYS=off` sends every job without a delay; unset means delays on, and the scheduler refuses to start on any other value. `compose.yaml` does not set it; the test stack turns it off (`tests/compose.fake-shop.yaml`) so that tests can read jobs right after a run.
- <a id="clean-up"></a>**Clean-up.** After sending, a run that claimed the minute deletes executions created more than 7 days ago that are no longer planned, then one-off jobs created more than 7 days ago, then Pending Watches created more than 24 hours ago (with their Checks, Changes and Alerts; their `watch_creations` row is kept, and their first-check job goes with the old one-off jobs), then Checks saved more than 7 days ago (`checks.created_at`, not the due time). Each kind goes in batches of 1,000 rows, each in its own transaction, at most 20 batches per run, oldest first; rows locked by someone else, such as a Confirm in progress, are skipped. A larger backlog is cleared over the next minutes. The ages and sizes are constants in `server/src/scheduler/scheduler.service.ts` and `server/src/watches/watch-housekeeping.ts`. The run's last log line gives the counts, for example `deleted 3 expired Pending Watch(es), 1000 old Check(s)`. An error is logged and stops that kind for the run; the other kinds still go and the run does not fail. A run stopped by SIGTERM skips the clean-up.
- Run one scheduler run on demand, as the tests do: `docker compose run --rm scheduler npm run scheduler:once`. To make a Watch due, set the `scheduled_at` of its planned execution in the past with SQL. To allow another run in the same minute, clear the record: `update scheduler_runs set last_minute = '2000-01-01'`.
- Unlike the API and the worker, these three run without a file watcher, so that they exit with an error when a setting is wrong; a changed file in `server/src` restarts them. See the logs with `docker compose logs scheduler check-worker browser-check-worker`.

## Second look

A value that differs from the Baseline is read once more before it counts. The check worker records nothing yet: it puts the same execution back on its own queue as `{"executionId","attempt","step":2}` with a delay, deletes the first message and takes other work meanwhile. The execution stays `running`. Under a backlog the second look can come later than the delay.

The second job reads the page again, and only this value is compared with the Baseline. With the Watch locked, and only if it is still Active:

- equal to the Baseline: one Check `unchanged`;
- different (also a third value, or a difference in letter case only): one Check `changed`, a row in `changes` (old value, new value, time), an [Alert](#alerts), and the new value becomes the Baseline and the observed value. All are saved together, and only for a job [newer than the last one used](#duplicate-and-late-jobs), so a job delivered twice changes nothing.

If the page cannot be read on the second look, it is a [Failure](#failures-and-broken-watches).

`SECOND_LOOK_DELAY_SECONDS` sets the delay of both check workers: whole seconds from 0 to 900, 10 if unset. A check worker refuses to start on any other value, an empty one too. `compose.yaml` does not set it, so locally it is 10; to try another value, add it to the `environment` of `check-worker` and `browser-check-worker`. The tests stop the stack's check worker and start their own with the delay they need.

## Failures and Broken Watches

A scheduled Check that cannot read the page, on either look, records one Check `failed` with its [reason](#watches). The execution is then retried: it becomes `retrying`, its `attempt` goes up by 1, the reason is its `error`, and the job's planned next execution is dropped. So the attempt of the planned execution, less 1, is the number of Failures in a row. A value over 2,000 characters is such a Failure (`value_too_long`). A recorded `unchanged` or `changed` Check ends the execution `succeeded`, and the next one starts again at attempt 1. A skipped late first look, [our own errors](#jobs-set-aside) and the first Check of a Pending Watch don't count.

After the 1st to 4th Failure in a row, the execution is due again 15 minutes, 1 hour, 4 hours and 12 hours after the Failure is saved (database time), in place of the next one the scheduler had planned. The waits are the task's retry delays.

The 5th Failure in a row has no retry left: the execution is `failed`, the job is `failed`, and the Watch is Broken. In one transaction it stores the reason, plans nothing more, keeps the Baseline and the observed value, and saves an [Alert](#alerts). Get Watch and the list show the reason only from then on. A Broken Watch is not checked again, does not count towards the limit of 20 and can only be deleted.

`CHECK_RETRY_DELAYS_SECONDS` sets the four waits of both check workers: exactly four whole numbers from 0 to 86400 separated by commas, `900,3600,14400,43200` if unset. A check worker refuses to start on any other value, an empty one too. `compose.yaml` does not set it; to try other values, add it to the `environment` of `check-worker` and `browser-check-worker`.

## Duplicate and late jobs

A job can arrive twice, late or out of order, and more than one scheduler can run. None of this gives a wrong result.

- **Late:** a first look whose due time is more than one interval (15 minutes) old, by database time, reads no page and records nothing. It is logged, its execution is `skipped` and the message deleted. A second look is finished however old it is.
- **Duplicate:** an execution that is no longer `queued` or `running`, or whose attempt is not the message's, was handled already: the message is dropped.
- **Sent before saved:** the scheduler sends a message before it commits that the execution is `queued`, so that a failed send leaves it planned. A worker therefore locks the execution as it loads it, which waits for the scheduler's transaction and then reads what it committed.
- **One save:** a check worker locks the Watch and reads its status and Baseline again. A Watch that is gone or no longer Active gets nothing. The column `jobs.last_run_at` holds the due time of the newest recorded Check, and an execution that is not newer (to the microsecond) is outdated: it records nothing and is `skipped`. The worker locks the job, then the execution, then the Watch. The Check, this time, the execution's status and what follows from the result (a retry, the Broken status, or the Change and the new Baseline, with any Alert) are saved together. If the Baseline changed while the page was read, so that a first look now differs, it takes a [second look](#second-look) instead.
- **Detected only when saving:** a repeated or outdated job still loads the page, and a repeated first look can queue an extra second look.
- **Deleting a Watch during a Check** is safe: deleting it deletes its jobs first, and an execution whose job or Watch is gone records nothing.
- **Two schedulers:** a run skips the executions that another run has locked.
- **Stuck processes:** every database connection of the service (API, workers, scheduler, Alert sender and migrations) has `idle_in_transaction_session_timeout` set to 30 seconds. The database ends a transaction left idle that long, which frees its locks; the process logs the failure and carries on. The server setting is unchanged, so a `psql` session of your own has no limit.

## Alerts

Each Change, and each Watch that becomes [Broken](#failures-and-broken-watches), produces one email to the User's email address. Locally and in tests it goes to the fake inbox: open <http://localhost:8025> to read it. With `EMAIL_SENDER=ses` it goes out through [Amazon SES](#email-ses).

- A check worker saves a row in `alerts` (Watch, type `change` or `broken`, the Change or none, created time, and the [state of sending](#retries)) in the same transaction as the Change or the Broken status, and notifies the Postgres channel `alerts`. A Change has at most one Alert, and a Watch at most one `broken` Alert. Changes recorded before Alerts existed get none. Deleting a Watch erases its Alerts.
- The `alert-sender` (`npm run start:alert-sender`, entry point `server/src/alert-sender.ts`) is a container from the same image as the API, with no port. It sends due Alerts, oldest first, when it starts, on each notification and on a backup timer. In one transaction it locks the oldest due Alert that nobody else holds, sends it, sets `sent_at` or records the failed attempt, and commits, so several senders can run.
- A send that fails, or gets no answer in 5 seconds, is logged and [retried later](#retries), up to 5 attempts. The other Alerts are still sent.
- A crash between sending and committing sends the email again. Only a failed send counts as an attempt, so an Alert that keeps causing a crash or a database error is retried without limit.
- If its listening connection drops, the sender connects and listens again, then checks the table. On SIGTERM it finishes the current Alert and exits.
- Deleting a Watch while its Alert is being sent waits for the send; the email may still go out.
- The email of a Change has the subject `Peekaboo: a change on <host name>`, and an HTML and a plain-text copy with the old value, the new value and the page address.
- The email of a Broken Watch has the subject `Peekaboo: a Watch on <host name> has stopped`. It says that the page could not be checked 5 times in a row and checking has stopped, gives the reason, the last value (the Baseline) and the page address, and says to create a new Watch.
- In both emails, page text and the address are escaped in the HTML, and only an `http` or `https` address is a link.
- Both emails end with the footer "You get this email because you created a Watch on <host name>. To stop these emails, delete the Watch in the Peekaboo extension." It has no link: Alerts are transactional, so there is no unsubscribe link.
- See the log with `docker compose logs alert-sender`. A changed file in `server/src` restarts it.

Settings of the sender:

- `EMAIL_SENDER`: `fake-inbox` or `ses`, `fake-inbox` if unset. `compose.yaml` does not set it. A deployment must set `ses`.
- `FAKE_INBOX_URL`: with `fake-inbox` only, the fake inbox, an `http` or `https` address. `compose.yaml` sets `http://fake-inbox:8025`. The fake inbox sender refuses to start without it, and also when `NODE_ENV` is `production`. With `ses` it is ignored.
- `SES_FROM_ADDRESS`: with `ses` only, and then required. The From of the emails, `alerts@your-domain` or `Peekaboo <alerts@your-domain>`, at an identity verified in SES.
- `AWS_REGION`: with `ses` only, and then required. The SES region, such as `eu-west-1`.
- `SES_ENDPOINT`: with `ses` only, optional. An `http` or `https` address that replaces SES's own, as LocalStack's `http://localstack:4566` in tests. Unset or empty, the sender calls the real SES.
- AWS credentials, with `ses`: from the AWS SDK's usual sources, such as `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` or the task role on ECS.
- `ALERT_BACKUP_INTERVAL_SECONDS`: the backup timer, whole seconds from 1 to 86400, 30 if unset. `compose.yaml` does not set it.
- `ALERT_RETRY_DELAYS_SECONDS`: the [waits after a failed send](#retries), exactly four whole numbers from 0 to 86400 separated by commas, `60,600,3600,21600` if unset. `compose.yaml` does not set it.
- `ALERT_SENDING_PAUSED`: `true` or `false`, `false` if unset. [Pauses sending](#pause-sending). `compose.yaml` takes it from your shell or the `.env` file.

The sender refuses to start if one of these is invalid, an empty value included. The error names the setting, never its value. At startup it logs which sender it uses, and the SES region.

### Retries

An Alert is due when it is not sent, not set aside, and either never tried or its wait has passed. After the 1st to 4th failed send the sender waits 1 minute, 10 minutes, 1 hour and 6 hours. There is no separate timer, so a retry can come up to one backup interval (30 seconds) late. A wait of 0 means due again from the next round.

The 5th failure sets the Alert aside: it is kept, logged as an error with its Watch, and never retried by itself. So an outage of more than about 7 hours sets Alerts aside. A rejected address is treated like an outage.

In `alerts`, `attempts` counts the failed sends, `next_attempt_at` says when the Alert is due again, `set_aside_at` when it was set aside, and `last_error` why the last send failed.

To revive a set-aside Alert, find its ID:

```sh
docker compose exec db psql -U peekaboo -d peekaboo -c "select id, watch_id, set_aside_at, last_error from alerts where set_aside_at is not null"
```

Then put the ID in place of `ALERT_ID`. The sender takes the Alert up within its backup interval:

```sh
docker compose exec db psql -U peekaboo -d peekaboo -c "update alerts set attempts = 0, next_attempt_at = null, set_aside_at = null where id = 'ALERT_ID'"
```

Use your own user and database name in these commands if you have changed them in `.env`.

### Pause sending

Add this line to the `.env` file next to `compose.yaml`:

```sh
ALERT_SENDING_PAUSED=true
```

Then recreate the sender. Emails continue until it has restarted:

```sh
docker compose up -d --build --no-deps alert-sender
```

Its log says `Alert sending is paused`. A paused sender sends nothing and counts no attempts. To set the pause for one command only, put `ALERT_SENDING_PAUSED=true` before it instead; the next recreation without it unpauses.

Pausing holds Alerts but does not delete them: all of them go out after unpausing. Remove wrong ones first. List the unsent Alerts:

```sh
docker compose exec db psql -U peekaboo -d peekaboo -c "select a.id, a.created_at, a.watch_id, a.type, c.old_value, c.new_value from alerts a left join changes c on c.id = a.change_id where a.sent_at is null order by a.created_at"
```

Delete a wrong one by its ID. It is not created again:

```sh
docker compose exec db psql -U peekaboo -d peekaboo -c "delete from alerts where id = 'ALERT_ID'"
```

To unpause, remove the line from `.env` and recreate the sender with the same command. Alerts still waiting for a retry go out when their wait has passed.

### Fake inbox

The fake inbox (`fake-inbox/server.mjs`) keeps the emails in memory, so a restart forgets them; restart it after editing the file. Its page shows each email's HTML in a sandboxed frame, so that no script runs. Besides the page it answers `POST /messages` (`{"to","subject","html","text"}`), `GET /messages` (oldest first), `DELETE /messages`, and `PUT /behaviour` (`{"mode":"ok"|"fail"|"hang","to"?}`) to refuse or never answer new emails, all of them or those to one address:

```sh
curl -X PUT http://localhost:8025/behaviour -H 'content-type: application/json' -d '{"mode":"fail"}'
```

## Email (SES)

With `EMAIL_SENDER=ses` the sender calls the SES API `SendEmail` (`@aws-sdk/client-ses`, `server/src/alerts/ses-email-sender.ts`) with the subject, the HTML and the plain text, From `SES_FROM_ADDRESS` and To the User's address. The AWS SDK does not retry by itself and the call is given up after 5 seconds; any error (throttling, a rejected address, a timeout) counts as one failed attempt and follows the [retries](#retries). SES accepting an email is all the sender sees: there is no bounce or complaint processing.

Locally, LocalStack runs SES too. The script `localstack/init/ready.d/ses-identity.sh` verifies the test From address `alerts@peekaboo.test` in `us-east-1`. LocalStack keeps the emails instead of sending them: read them at <http://localhost:4566/_aws/ses>, and forget them with `curl -X DELETE http://localhost:4566/_aws/ses`. To send through it, recreate the sender with:

```sh
SES_FROM_ADDRESS='Peekaboo <alerts@peekaboo.test>' SES_ENDPOINT=http://localstack:4566 \
  AWS_REGION=us-east-1 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test \
  docker compose -f compose.yaml -f compose.ses.yaml up -d --build --no-deps alert-sender
```

`compose.ses.yaml` sets `EMAIL_SENDER=ses`, takes the other settings from your shell, and removes `FAKE_INBOX_URL`. Recreate the sender without it to go back to the fake inbox.

### Set up the domain

Done by hand in the AWS console, outside the temporary environment, once. Emails are sent from a domain you own.

1. In SES, in the region you will send from, open **Configuration > Identities > Create identity**, choose **Domain**, and enter the domain.
2. Keep **Easy DKIM** with RSA 2048 bits. SES shows three CNAME records: add them at your DNS provider. The identity becomes **Verified** once SES sees them, usually within an hour.
3. Optional: under **Custom MAIL FROM domain**, set a subdomain such as `mail.your-domain`, and add the MX and SPF (TXT) records SES shows. Without it the envelope sender is an `amazonses.com` address.
4. Add a DMARC record at `_dmarc.your-domain`, for example `v=DMARC1; p=none;`.

### Leave the sandbox

A new SES account is in the sandbox: it sends only to verified addresses, 200 emails a day. To send to Users, open **Account dashboard > Request production access** and say:

- **Mail type:** transactional.
- **Use case:** a User creates a Watch on a web page and gets an email when the watched value changes, or when the page can no longer be checked. Only the address of the User's own Google sign-in gets emails.
- **Opt-out:** each email says how to stop: delete the Watch in the Peekaboo extension. There is no marketing mail.
- **Bounces and complaints:** handled by SES's account-level suppression list, on for bounces and complaints.

### Suppression list

SES does not send to an address on the account-level suppression list. The sender is told the email was accepted, so such an Alert counts as sent but never arrives. Check that the list is on, for bounces and complaints, and what it holds:

```sh
aws sesv2 get-account --region REGION --query SuppressionAttributes
aws sesv2 list-suppressed-destinations --region REGION
```

To turn it on: `aws sesv2 put-account-suppression-attributes --region REGION --suppressed-reasons BOUNCE COMPLAINT`.

### Send a real email by hand

Once the domain is verified, send one Alert to your own inbox through real SES. In the sandbox, verify your own address first (**Identities > Create identity > Email address**).

1. Start the stack with the sender on SES. Credentials come from your shell; use a user or role allowed `ses:SendEmail`:

   ```sh
   export SES_FROM_ADDRESS='Peekaboo <alerts@your-domain>' AWS_REGION=your-region
   export AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=...   # and AWS_SESSION_TOKEN if you have one
   docker compose -f compose.yaml -f compose.ses.yaml up -d --build alert-sender
   ```

2. Create a test User with your email, a Watch, a Change and its Alert. Put your address in place of `you@example.com`:

   ```sh
   docker compose exec db psql -U peekaboo -d peekaboo -c "
   with u as (insert into users (google_subject, email) values ('manual-ses-test-' || gen_random_uuid(), 'you@example.com') returning id),
   w as (insert into watches (user_id, page_address, website, selector, alternative_selectors, status, observed_value, baseline, confirmed_at)
     select id, 'https://example.com/', 'example.com', 'h1', '{}', 'active', 'new value', 'new value', now() from u returning id),
   c as (insert into changes (watch_id, old_value, new_value) select id, 'old value', 'new value' from w returning id, watch_id),
   a as (insert into alerts (watch_id, type, change_id) select watch_id, 'change', id from c returning id)
   select pg_notify('alerts', ''), id from a"
   ```

3. Check `docker compose logs alert-sender` and your inbox. The email is `Peekaboo: a change on example.com`.
4. Comment the result on issue #30. Then delete the test User's Watch, which erases its Change and Alert, and the User:

   ```sh
   docker compose exec db psql -U peekaboo -d peekaboo -c "delete from watches where user_id in (select id from users where google_subject like 'manual-ses-test-%'); delete from users where google_subject like 'manual-ses-test-%'"
   ```

5. Recreate the sender without `compose.ses.yaml` to go back to the fake inbox: `docker compose up -d --build --no-deps alert-sender`.

### Status

Updated by hand after each check. It holds no AWS account ID or support case number.

| | |
|---|---|
| Domain | not yet set up |
| Region | not yet set up |
| DKIM | not yet set up |
| Sandbox | not yet set up: production access not requested |
| Checked | 2026-12-07 |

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

A signed-in User creates a Watch, reads it back, confirms its value, lists their Watches and deletes them. All routes need `Authorization: Bearer <access token>`.

| Request | Body | Answer |
|---|---|---|
| `POST /watches` | `{ "pageAddress": "...", "selector": "...", "alternativeSelectors": ["...", ...] }` | 201 `{ "id": "<uuid>" }` |
| `GET /watches/<id>` | none | 200 `{ "id": "<uuid>", "status": "pending", "observedValue": null, "failureReason": null }` |
| `GET /watches` | none | 200 a list, newest first, of `{ "id": "<uuid>", "pageAddress": "...", "status": "pending", "observedValue": null, "failureReason": null, "lastChange": null }` (`[]` when there are none) |
| `DELETE /watches/<id>` | none | 204 with no body; 404 if not found |
| `POST /watches/<id>/confirm` | none | 200 `{ "id": "<uuid>", "status": "active", "observedValue": "...", "failureReason": null }` |

- A new Watch is Pending, and `observedValue` is `null` until it has been read.
- Limits: a User with 20 Pending or Active Watches gets 429 `reason: "watch_limit_reached"`; a User who made 10 creations in the last hour gets 429 `reason: "creation_rate_limited"` (reported first if both apply). Deleting a Watch does not give its creation back. Creations are logged in `watch_creations`; the limits are constants in `server/src/watches/creation-limits.ts`.
- Once the Watch is saved, with a one-off `first-check` [job](#scheduler-and-check-workers) and its execution, a message `{"executionId": "<uuid>", "attempt": 1}` goes on the `first-check` queue. If that fails, the Watch, its job and its creation log row are removed again and the request gets 500 `reason: "first_check_not_queued"` (after 5 seconds at most). If the removal fails too, the answer is the same, the Pending Watch is logged and stays.
- The worker takes jobs one at a time, so a slow page delays the jobs behind it. It first reads the page with a plain request: redirects are followed, it gives up after 30 seconds, it connects only to [public addresses](#internal-addresses), and it sends a Chrome `User-Agent`. The selector must match exactly one element. Its text loses `script` and `style` content; `<br>` and block elements (such as `div`, `p`, `li` and table parts) become spaces, inline tags add none; all whitespace, including the non-breaking space, collapses to one space; and the result is trimmed. `observedValue` then shows it while the Watch is still Pending. The value is stored only if the Watch is still Pending and has none.
- If the plain request finds no element or several, or one without text, the worker reads the page again with a browser. No other problem leads to the browser. It sends the same `User-Agent` and `Accept-Language` and follows redirects, and a bad status or challenge counts as for a plain request. It waits for the page to load, then for the network to be quiet for half a second (at most 10 seconds), then up to 5 seconds for one visible element with text; 30 seconds in all. A page not loaded by then is `unreachable`. An address that the browser treats as a download (such as a PDF, ZIP or CSV file, or an attachment) is `element_not_found` at once.
- A read is limited to 5 MB, the constant `MAX_PAGE_BYTES` in `server/src/first-check/read-page.ts`. A plain request counts the page unpacked, as it arrives, and refuses an answer that declares a larger `Content-Length` before reading it. The browser counts all that comes back from sites for the read, scripts and other downloads included, as sent over the network (packed, and encrypted for HTTPS). Past the limit the read stops at once with `page_too_large`, even if the element was already there. The browser never requests images, video or fonts.
- The browser applies the selector as standard CSS (`querySelectorAll`), not inside iframes or shadow DOM; a selector it rejects is `element_not_found`. Every match counts, hidden ones too: a visible and a hidden element are 2 matches. The value is the element's rendered visible text (`innerText`, so styling such as capitals shows), cleaned as above. An element that is not displayed or is `visibility: hidden` counts as empty; a transparent or off-screen one is visible. Elements without `innerText`, such as those inside SVG, count as empty too.
- `watches.reading_method` is `plain` or `browser`, saved together with the first value and never changed; it is `null` without a value. The API does not show it. A plain attempt and then a browser one can together take longer than the 60 seconds the extension will wait.
- A problem with the page, after the browser too if it was tried, leaves `observedValue` `null`, stores a `failureReason` (below) and drops the job without a retry; the Watch stays Pending. The free-text problem is logged. An error of our own (for example the database is down, or the browser cannot start or crashes) leaves the job on the queue, and it comes back after 2 minutes, until it is [set aside](#jobs-set-aside).
- `failureReason` is `null` unless the first Check could not read a value, or the Watch is [Broken](#failures-and-broken-watches), when it is the reason of the last Failure. For first Checks, the first result wins, a value or a reason: once one is stored, a later job changes nothing.

  | `failureReason` | When |
  |---|---|
  | `blocked` | status 401, 403 or 429, or the header `cf-mitigated: challenge` on any status (checked first) |
  | `page_gone` | status 404 or 410 |
  | `unreachable` | any other status that is not 2xx, no answer (unknown host, refused connection, TLS error, redirect loop, 30-second limit) |
  | `element_not_found` | the selector matches 0 or 2 or more elements, or the text is empty after cleaning (in the browser also: the element is hidden) |
  | `value_too_long` | the text is over 2,000 characters after cleaning (counted in Unicode characters) |
  | `address_not_allowed` | the page, or where it redirects to, is at an [address that is not allowed](#internal-addresses); the browser is then not tried after a plain request |
  | `page_too_large` | the page is larger than 5 MB (5 × 1024 × 1024 bytes); the browser is then not tried after a plain request |

- Confirming makes the observed value the Baseline and the Watch Active. It also sets `confirmed_at` and makes the Watch's recurring `page-check` [job](#scheduler-and-check-workers), with its first execution at a random point within the next 15 minutes, from database time, so that Watches confirmed together are not all due in the same minute. The interval is the constant `CHECK_INTERVAL_MINUTES` in `server/src/watches/check-interval.ts`.
- Confirming is idempotent: an Active Watch answers 200 as it is, and its Baseline, `confirmed_at` and due time are not touched, so a double click or a retry is safe. A Pending Watch with no value yet gets 409 `The Watch has no value to confirm yet`, and a Broken Watch gets 409 `A Broken Watch cannot be confirmed`; neither changes. Another User's Watch, an unknown ID and an ID that is not a UUID get the 404 below. Get Watch does not show the Baseline or the due time.
- Create Watch refuses with a fixed `reason` next to a `message`, and creates nothing:

  | Status | `reason` | When |
  |---|---|---|
  | 400 | `invalid_input` | `pageAddress` and `selector` are not non-empty text, or `alternativeSelectors` is not a list of non-empty text (the message names the field); the address is not a web address the URL parser accepts; the selector is not valid CSS. Extra fields are ignored |
  | 422 | `address_not_allowed` | the scheme is not `http` or `https` (any letter case), or the address has a user name or password, or its host is, or resolves to, an [address that is not public](#internal-addresses). A name that can't be looked up within 5 seconds is accepted. This last check comes before the limits |
  | 500 | `first_check_not_queued` | the first Check could not be queued |

  The address is stored exactly as sent. A body that is not valid JSON gets a 400 with a message only.
- The list holds only the User's own Watches (any status, no selector), with no paging; `lastChange` is the newest Change, `{ "oldValue": "...", "newValue": "...", "at": "<ISO time>" }`, or `null` if there is none, and `observedValue` is then the new value. Get Watch does not show it. Delete removes the Watch row at once, whatever its status, and a Pending Watch's queued first Check then finds nothing. A repeated Delete gets the 404 below, which means "already gone". Later tables that point to a Watch must use `ON DELETE CASCADE`.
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

The API refuses to start if `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_USER`, `DATABASE_PASSWORD`, `DATABASE_NAME`, `AUTH_TOKEN_SECRET`, `GOOGLE_CLIENT_ID` or `FIRST_CHECK_QUEUE_URL` is missing or invalid. The worker needs the database settings and `FIRST_CHECK_QUEUE_URL`, the scheduler the database settings, `FIRST_CHECK_QUEUE_URL`, `PLAIN_CHECK_QUEUE_URL` and `BROWSER_CHECK_QUEUE_URL` (and refuses an invalid [`SCHEDULER_SPREAD_DELAYS`](#pacing) or [`SCHEDULER_LOOKAHEAD_SECONDS`](#look-ahead)), the check worker the database settings and `PLAIN_CHECK_QUEUE_URL`, the browser check worker the database settings and `BROWSER_CHECK_QUEUE_URL`, the Alert sender the database settings and [`FAKE_INBOX_URL`](#alerts), and the migration step only the database settings. The check workers also refuse an invalid [`SECOND_LOOK_DELAY_SECONDS`](#second-look) or [`CHECK_RETRY_DELAYS_SECONDS`](#failures-and-broken-watches), the worker and the browser check worker an invalid [`BROWSER_RESTART_AFTER_PAGES`](#worker), the API and these three workers [`ALLOWED_INTERNAL_HOSTS`](#internal-addresses) in production, and the Alert sender an invalid [setting of its own](#alerts).

`DATABASE_SSL` is unset locally, for a plain connection. In the cloud it is `verify`: SSL, with the database's certificate checked against the RDS certificates that the production image downloads when it is built (to `/app/rds-global-bundle.pem`; rebuild to pick up new ones). Any other value is refused.

`FIRST_CHECK_QUEUE_URL` is the address of the first Check queue, and `PLAIN_CHECK_QUEUE_URL` and `BROWSER_CHECK_QUEUE_URL` of the two queues of scheduled Checks. The scheduler sends to all three. Locally, `compose.yaml` sets them, with `SQS_ENDPOINT` (the local queue, left unset in the cloud), `AWS_REGION` and the dummy `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`.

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

## Extension

The browser extension lives in `extension/`, as plain ES modules with no build step (Manifest V3). It holds sign-in with Google, the list of your Watches, element picking and the selector builder.

### Load it

1. Start the service (see [Run it](#run-it)).
2. In Chrome, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the `extension/` folder.
3. Click the Peekaboo icon in the toolbar (pin it from the puzzle-piece menu) to open the popup.

The extension ID is fixed by the public `key` in `extension/manifest.json`: it is always `heoficobhchldenckpnmmnkgdfijmdgl`. After editing a file, click the reload arrow on the extension's card.

### Sign-in

The popup offers **Sign in with Google**. The background service worker opens Google's window (`chrome.identity.launchWebAuthFlow`) and asks for an ID token (OpenID Connect, `response_type=id_token`) with a random nonce. It refuses a token whose nonce is not the one it sent, sends the token to `POST /auth/google`, and keeps the tokens and the email from the ID token in `chrome.storage.local`, so the sign-in survives a browser restart. The popup then shows "Signed in as <email>".

- `extension/auth.js` exports `apiFetch(path, init)`, a `fetch()` for the API as the signed-in User. Before a call it renews an access token that ends within 30 s (`POST /auth/refresh`); on a 401 it refreshes once and retries once. The popup does the same check when it opens.
- A refused refresh token wipes the stored sign-in, and the popup says "Your sign-in has ended, please sign in again". If the API can't be reached or answers 5xx, it says "Can't reach Peekaboo, try again" and the sign-in is kept. Closing Google's window leaves you signed out, with no message.
- There is no sign-out: to switch Google accounts, remove the extension and load it again.
- Tokens are never logged.

`extension/config.js` holds the API address (`http://127.0.0.1:3000`) and the Google client ID. The API address is also in `host_permissions` in `extension/manifest.json`: change both together.

Real sign-in needs your own Google OAuth client, once:

1. In the [Google Cloud console](https://console.cloud.google.com/apis/credentials), create an OAuth client ID of type **Web application**.
2. Add the authorised redirect URI `https://heoficobhchldenckpnmmnkgdfijmdgl.chromiumapp.org/` (with the final `/`).
3. Put the client ID in `GOOGLE_CLIENT_ID` in `extension/config.js`, and the same value in the API's `GOOGLE_CLIENT_ID` (in a `.env` file next to `compose.yaml`), since the API checks that the token was issued for it. Then reload the extension and restart the service.

Google's documentation describes this implicit flow, but recommends other flows for new web apps, so check it by hand with your client ID.

Its tests (`tests/53-extension-sign-in.test.mjs`) load the real extension in Playwright's Chromium against the whole service in [test mode](#test-mode). They replace Google's window inside the extension with an unsigned JWT-shaped ID token (`header.payload.`, `"alg": "none"`), which the fake Google of test mode accepts besides the plain JSON one:

```sh
npm ci
npx playwright install chromium
node --test tests/53-extension-sign-in.test.mjs
```

### Your Watches

Once signed in, the popup lists your Watches, newest first, each time it opens: the page's host (a link that opens the page in a new tab), the status ("Watching", "Waiting for confirmation" or "Stopped"), the value and the last Change. A Broken Watch gives its reason and says to create a new Watch; the reason sentences in `extension/messages.js`, which the popup and the in-page bar share, are copied from the Broken email (`server/src/alerts/broken-email.ts`), so change both together. **Delete**, then **Yes**, deletes a Watch. The popup asks the background service worker with `{ type: 'listWatches' }` and `{ type: 'deleteWatch', id }`, which calls `GET /watches` and `DELETE /watches/<id>` through `apiFetch`. Its tests:

```sh
node --test tests/54-extension-watches.test.mjs
```

### Picking an element

Once signed in, **Pick an element** (above the Watch list) closes the popup and starts picking on the current tab: the element under the pointer is outlined, and clicking it picks it without the page seeing the click. A bar at the bottom shows `Picked: “<text>”` with **Pick again** and **Cancel**. Elements with no text (photos, iframes), inside a shadow root, or with over 2,000 characters are refused, and picking goes on. **Esc**, **Cancel**, or leaving or reloading the page ends it and keeps nothing. On pages Chrome keeps extensions out of (`chrome://`, the Web Store), the popup says "Peekaboo can't pick on this page".

- The background service worker injects `extension/picker.js` (`chrome.scripting`, with the `activeTab` permission), which loads `selector.js` as a web-accessible resource. The picker's cover, outline and bar live in a shadow root, so the page's styles don't reach them. The cover stops pointer events before they reach the page's own elements and bubbling listeners; listeners the page added earlier on `window` in the capture phase still see them, aimed at the picker's host element (a known limitation).
- The background keeps each tab's pick in `chrome.storage.session` under `pick:<tabId>`, as `{ pageAddress, selector, alternatives, text }` (`pageAddress` without the `#…` part), and removes it when picking ends (Esc, Cancel, leaving or reloading the page), on **Pick again**, or when the tab closes. A page that changes its own address (`history.pushState`, the `#…` part, or Back between addresses of the same page) keeps the pick and the bar; `pageAddress` is the address at the click. A page change is noticed by the picker itself (`pagehide`), so if a page crashes, its pick stays until the tab closes or the next pick. `{ type: 'getPick', tabId }` reads it.

Its tests load a copy of the extension whose manifest also has `<all_urls>` host access, since a test cannot click the toolbar icon that grants `activeTab`:

```sh
node --test tests/55-extension-picking.test.mjs
```

### Creating a Watch

After a pick, **Watch this** creates a Watch from it (`POST /watches`) and the bar says "Checking the page…". The bar asks for the Watch every 2 seconds (`GET /watches/<id>`) until the service has read the page, then shows `The service sees: “<value>”` with **Confirm** and **Discard**; if that differs from the text you picked, it adds "This is not what you picked: check before confirming." **Confirm** makes the Watch Active with that value as its Baseline and says you'll get an email when it changes; **Done** closes the bar. **Discard** deletes the Watch and goes back to picking.

- With no value after 60 seconds, or when the first Check gives a reason (for example the element was not found), the extension deletes the Watch and says why, with **Try again** (a new Watch from the same pick) and **Cancel**. The poll interval and the time limit are `POLL_INTERVAL_MS` and `CHECK_TIME_LIMIT_MS` in `extension/config.js`.
- Refusals of the create (address not allowed, the 20-Watch limit, 10 creations an hour, the first Check not queued, a part the service can't watch), an ended sign-in and an API out of reach are each explained in the bar.
- **Cancel**, **Esc**, leaving or reloading the page, or closing the tab while the Watch is still Pending deletes it. If that delete fails, the clean-up removes the Pending Watch after 24 hours.
- The background service worker makes every call (`createWatch`, `pollWatch`, `confirmWatch` and `discardWatch` messages, described in `extension/background.js`), and keeps the tab's Pending Watch id in `chrome.storage.session` under `watch:<tabId>`.

Its tests run the real worker on pages of the fake shop, which the test's Chromium reaches at the worker's address `http://fake-shop:8080/…`, and a copy of the extension with a 1-second interval and a 20-second limit:

```sh
node --test tests/56-extension-create-watch.test.mjs
```

### Selector builder

`extension/selector.js`: `buildSelectors(element)` returns `{ selector, alternatives }` for a clicked element, or `null` for an element inside a shadow root or not attached to the page.

- It uses only CSS that both Chromium and cheerio handle: `#id`, `[attr="…"]`, tag, `.class`, `>` and `:nth-of-type()`. Every selector it returns matches exactly the clicked element.
- Candidates, best first: the ID; data attributes (`data-testid`, `data-test`, `data-qa`, `data-cy`, then any other; values longer than 100 characters are skipped); the tag with its classes (`span.price`); one of those under the nearest ancestor whose stable ID or data attribute matches only that ancestor (`#product-2 > span.price`); the position path (`body > main > div:nth-of-type(2) > span`), which always matches. Candidates that match no element or several are dropped. Up to 4 others are returned as alternatives.
- An ID or class name that looks generated goes after all the stable candidates, before the position path. It looks generated if it starts with `css-`, `sc-`, `jsx-`, `svelte-`, `emotion-`, `ember`, `ext-gen`, `mui-`, `ng-` or `_ngcontent-` followed by digits or a hash (a run with a digit, or with both upper and lower case); contains `:`, `«` or `»`; has a part (split on `-` and `_`) of 6 or more characters with both letters and digits, or ending in 5 or more digits; or is longer than 40 characters. So `product-12345` ranks low too.

Its tests (`tests/52-selector-builder.test.mjs`) need no Docker, only a local headless Chromium, which `npx playwright install chromium` downloads once (to `~/Library/Caches/ms-playwright` on macOS):

```sh
npm ci
npx playwright install chromium
node --test tests/52-selector-builder.test.mjs
```

## Checks

```sh
cd server
npm ci
npm run typecheck
npm run build
```

## Cloud environment

The cloud environment is Terraform in `infra/`:

- `infra/bootstrap/` creates the S3 bucket for the Terraform state, once per AWS account. Its own state stays on your machine.
- `infra/env/` is the network, the database, the queues, the API and the other services. Its state is in that bucket, locked with an S3 lock file.
- `infra/env.sh up|down` creates or removes `infra/env`, and `up` also deploys the API and the services.
- `infra/load-test.sh` runs the load test on it (see [Load test on AWS](#load-test-on-aws)).

What `up` creates in `eu-north-1`: a VPC (`10.0.0.0/16`) across two availability zones, with two public subnets that route to an internet gateway and two private subnets with no route out (there is no NAT gateway). PostgreSQL 18 (`db.t4g.micro`, 20 GB gp3, single-AZ, encrypted, SSL required, backups kept 1 day) runs in the private subnets and is not publicly accessible. It accepts port 5432 only from the "app" and "worker" security groups. The database and its user are both `peekaboo`. RDS keeps the master password in Secrets Manager; Terraform never sees it. Every resource is tagged `Project=peekaboo` and `ManagedBy=terraform`.

The API runs as one ECS Fargate task (ARM64, 0.25 vCPU, 0.5 GB) in a public subnet with a public IP, in the "app" security group. It accepts port 3000 only from the VPC link of an API Gateway HTTP API, which is its HTTPS address, `https://<id>.execute-api.eu-north-1.amazonaws.com`. The address changes on every `up` after a `down`, and a request may take at most 30 s. The task runs the production image (`NODE_ENV=production`, so [test mode](#test-mode) is refused) and connects to the database with `DATABASE_SSL=verify`. `AUTH_TOKEN_SECRET` is generated by Terraform into Secrets Manager (it is also in the encrypted Terraform state), and the database user and password come from the RDS secret. When RDS changes the password, every 7 days, the API's health check fails and ECS replaces the task, which reads the new one: expect a short break. Logs are in CloudWatch, in `/ecs/peekaboo-api`, for 7 days.

Five more ECS services, with no port, run the rest of the pipeline: one task each, except the three workers, which [scale](#scaling) between 1 task and their maximum. Each has its own task role with only what it needs, and its own log group, `/ecs/peekaboo-<service>`, kept 7 days:

| Service | Image | Size | Security group |
|---|---|---|---|
| `scheduler` | `peekaboo-api` | 0.25 vCPU, 0.5 GB | app |
| `plain-check-worker` | `peekaboo-api` | 0.25 vCPU, 0.5 GB | worker |
| `alert-sender` | `peekaboo-api` | 0.25 vCPU, 0.5 GB | app |
| `first-check-worker` | `peekaboo-worker` (Chromium) | 0.5 vCPU, 1 GB | worker |
| `browser-check-worker` | `peekaboo-worker` (Chromium) | 0.5 vCPU, 1 GB | worker |

The queues `peekaboo-first-check`, `peekaboo-plain-check` and `peekaboo-browser-check` have the local settings, each with its `-dead` queue. The "worker" security group takes nothing in and lets out only to addresses outside `10.0.0.0/8` and to the database: a second layer behind the [address check](#internal-addresses). It cannot block the ECS task metadata endpoint. Chromium runs with its sandbox off, as locally: settle that before you share the address with anyone. The Alert sender sends through SES from `ses_from_address`. The services read the database password when they start. Like the API, each has a health check: every minute it opens a new database connection (`dist/database-check.js`), so after RDS changes the password (every 7 days) the check fails three times in a row and ECS replaces the task, which reads the new one. Expect a few minutes when the services can't reach the database.

**Scaling:** each worker scales on the jobs waiting in its own queue, through 6 more CloudWatch alarms that send no email (see [Scaling](#scaling)).

**Alarms:** 11 CloudWatch alarms email `alarm_email` through the SNS topic `peekaboo-alarms` when they go off and again when they clear (see [Alarms](#alarms)).

**Cost:** about $44–55 a month while up: the database, its storage and secret (about $13–15), the API task and its public IP (about $7–11), the five other services and their public IPs (about $20–25), the other secret, small amounts for API Gateway, SQS, SES, ECR and logs, and about $2–3 for the custom metrics and alarms. With every worker at its maximum (10, 5 and 3 tasks), the workers' tasks cost about $0.26 an hour, plus $0.005 an hour for each task's public IP. These are typical prices, not checked against a bill. While down, only the state bucket costs anything, a few cents a month.

**`down` deletes the database and all its data for good**: there is no final snapshot and no deletion protection. It removes everything else too, images included, but never the state bucket.

### Install the tools

```sh
brew install hashicorp/tap/terraform awscli
terraform version   # 1.17.x
```

`up` also builds the two images with Docker, for ARM64, which a Mac with Apple silicon builds natively. The first push of the worker image, with Chromium, is slow.

### Sign in

Use IAM Identity Center rather than access keys. In the AWS console, turn on IAM Identity Center, create a user, and give it the `AdministratorAccess` permission set on your account (about 10 minutes). Then, once:

```sh
aws configure sso          # name the profile, for example peekaboo
```

And each time the sign-in has expired:

```sh
export AWS_PROFILE=peekaboo AWS_REGION=eu-north-1
aws sso login
```

`env.sh` uses whatever profile `AWS_PROFILE` names, always in `eu-north-1`; `AWS_REGION` is for the commands you run by hand below. Before Terraform changes anything, it prints the account ID it is about to use, in your terminal only. Check it.

### Create the state bucket (once)

```sh
terraform -chdir=infra/bootstrap init
terraform -chdir=infra/bootstrap apply
```

Type `yes` when asked. This creates the bucket `peekaboo-tfstate-<random>` (versioned, encrypted, public access blocked) and writes its name to `infra/backend.hcl`, which git ignores. Keep `infra/bootstrap/terraform.tfstate` too; git ignores it as well.

On a new clone, or if `infra/backend.hcl` is lost, recreate it from the bucket list instead of running the bootstrap again:

```sh
aws s3 ls | grep peekaboo-tfstate-
printf 'bucket = "%s"\nregion = "eu-north-1"\n' peekaboo-tfstate-XXXXXXXX > infra/backend.hcl
```

### Google client ID (once)

The API checks that sign-in tokens were issued for your Google client ID (see [Sign-in](#sign-in-1) under Extension). Put it in `infra/env.auto.tfvars`, which git ignores:

```sh
echo 'google_client_id = "YOUR_CLIENT_ID.apps.googleusercontent.com"' > infra/env.auto.tfvars
```

### SES From address (once)

The Alert sender needs a From address at a domain verified in SES in `eu-north-1` (set up by hand, see [Email (SES)](#email-ses)). Add it to `infra/env.auto.tfvars`:

```sh
echo 'ses_from_address = "Peekaboo <alerts@YOUR_DOMAIN>"' >> infra/env.auto.tfvars
```

`up` refuses to start without it. The sender's role may send only from that address or its domain.

**Without a domain, while testing:** SES can also send from one verified address, such as your own Gmail address. In the SES console in `eu-north-1`, open **Identities > Create identity > Email address**, enter it, and click the link SES emails you. Then use it as the From address, for example `ses_from_address = "Peekaboo <you@gmail.com>"`. Since the email doesn't come from Google's servers, Gmail may put Alerts in spam. Use a domain before anyone else uses Peekaboo. While your SES account is in the sandbox, SES delivers only to verified addresses: verify your own (in the SES console, Identities, Create identity, Email address) and sign in to the extension with it.

To pause sending, add `alert_sending_paused = true` to `infra/env.auto.tfvars` and run `up` again: the sender restarts with `ALERT_SENDING_PAUSED=true`. Remove it, or set `false`, and run `up` again to send what was held back. While sending is paused, the unsent-Alert alarm goes off after about 10 minutes.

### Alarm email (once)

The [alarms](#alarms) are emailed to you. Add your address to `infra/env.auto.tfvars`:

```sh
echo 'alarm_email = "YOU@EXAMPLE.COM"' >> infra/env.auto.tfvars
```

`up` refuses to start without it. After each `up` that follows a `down`, AWS sends "AWS Notification - Subscription Confirmation" to that address: click its link, or no alarm email arrives.

### Up and down

```sh
infra/env.sh up      # the database takes several minutes
infra/env.sh down
```

Each shows the account and runs `terraform init`. `up` then:

1. Refuses uncommitted changes, since the images are tagged with the git commit, and refuses to go on without `infra/env.auto.tfvars` (or `TF_VAR_google_client_id`). Terraform refuses a missing variable, such as `ses_from_address` or `alarm_email`, before changing anything.
2. Applies everything with no task yet, and the alarms' emails off: you check the plan and type `yes`.
3. Builds the production images (`docker build --platform linux/arm64 --target production`) of `server/Dockerfile` and `server/Dockerfile.worker`, and pushes them to `peekaboo-api` and `peekaboo-worker` in ECR.
4. Runs the migrations as a one-off ECS task, and waits for it. If they fail, it stops and prints the command that shows their logs; nothing is started.
5. Applies again with one task of the API and of each service, and the alarms' emails on (type `yes`), and waits until the API is healthy and the services run.
6. Prints the API's address.

`down` destroys everything after you type `yes`. If a command stops with an error, it shows the message and exits non-zero; fix the cause and run the same command again. Without `infra/backend.hcl` it refuses to run. After `up`, `terraform -chdir=infra/env output` shows the VPC, subnets, "app" security group, database endpoint, port and name, the ARN of the password secret, and the API's address.

To use the deployed API from the extension, put the printed address in `API_URL` in `extension/config.js` (no final `/`) and reload the extension. `extension/manifest.json` already allows `https://*.execute-api.eu-north-1.amazonaws.com/*`.

### Check it by hand

After `up`, the database must not answer from your machine:

```sh
nc -vz -w 5 "$(terraform -chdir=infra/env output -raw db_endpoint)" 5432   # must time out
```

After `up`, the API must answer and test mode must be off:

```sh
api="$(terraform -chdir=infra/env output -raw api_url)"
curl -i "$api/health"    # 200
curl -i "$api/test/me"   # 404
```

Then, with the address in `extension/config.js`, sign in with the extension and list your Watches.

A Change must arrive by email: create a Watch from the extension on a page you control, wait for it to be confirmed, change the text it watches, and within its interval (plus about a minute) the Change email arrives at your address. If not, read the logs of each step:

```sh
aws logs tail /ecs/peekaboo-scheduler --since 30m   # also: -first-check-worker, -plain-check-worker,
                                                    # -browser-check-worker, -alert-sender
```

An alarm must arrive by email. With the subscription confirmed, stop the scheduler:

```sh
aws ecs update-service --cluster peekaboo --service peekaboo-scheduler --desired-count 0
```

Within about 6 minutes, "ALARM: peekaboo-scheduler-stopped" arrives. Start it again with `--desired-count 1` (or run `up`), and within a few minutes "OK: peekaboo-scheduler-stopped" arrives. In the CloudWatch console, Metrics, the `Peekaboo` namespace shows `SchedulerRuns`, `Checks`, `ChecksChanged`, `ChecksFailed` and `OldestUnsentAlertSeconds`.

After `down`, only the state bucket may be left:

```sh
aws resourcegroupstaggingapi get-resources --region eu-north-1 \
  --tag-filters Key=Project,Values=peekaboo --query 'ResourceTagMappingList[].ResourceARN'
```

The tag list can show a deleted resource for a while; check again later if the list has more than the bucket.

### Alarms

Each alarm emails `alarm_email` when it goes off (ALARM) and when it clears (OK). Its description says where to look. They are quiet while `up` runs no task.

| Alarm | Goes off when | Look at |
|---|---|---|
| `peekaboo-<queue>-oldest-job` (first-check, plain-check, browser-check) | a job has waited over 5 minutes | the worker's log group |
| `peekaboo-<queue>-dead-letters` | the `-dead` queue holds a job | the worker's log group, then the jobs |
| `peekaboo-alert-unsent` | an Alert has waited unsent over 10 minutes (3 minutes in a row), sending is paused, or the Alert sender prints nothing for 3 minutes | `/ecs/peekaboo-alert-sender` |
| `peekaboo-alert-set-aside` | an Alert was set aside in the last 5 minutes; it clears by itself | `/ecs/peekaboo-alert-sender` |
| `peekaboo-scheduler-stopped` | the scheduler has not run in any of the last 5 minutes | `/ecs/peekaboo-scheduler` |
| `peekaboo-checks-changed` | over 20% of Checks found a Change across 15 minutes | the check workers' log groups |
| `peekaboo-checks-failed` | over 30% of Checks failed across 15 minutes | the check workers' log groups |

The two rate alarms count only when there were at least 20 Checks in those 15 minutes, so a small environment gets none. The scheduler and the Alert sender print their metrics as JSON lines in CloudWatch's embedded metric format (`server/src/metrics.ts`); CloudWatch reads them from their log groups. The queue alarms use the metrics SQS keeps.

A dead-letter alarm stays on until the `-dead` queue is empty. Look at its jobs, then purge it (here `plain-check-dead`):

```sh
url="$(aws sqs get-queue-url --queue-name peekaboo-plain-check-dead --query QueueUrl --output text)"
aws sqs receive-message --queue-url "$url" --max-number-of-messages 10 --visibility-timeout 0
aws sqs purge-queue --queue-url "$url"
```

### Scaling

The plain-check, browser-check and first-check workers each scale on the jobs waiting in their own queue (`ApproximateNumberOfMessagesVisible`, the maximum over 1 minute). Application Auto Scaling changes the service's task count; the scheduler, the Alert sender and the API do not scale.

| Worker | Tasks | Adds | Removes |
|---|---|---|---|
| `plain-check-worker` | 1 to 10 | 1 at 10 jobs waiting, 2 at 50, 4 at 200; then waits 60 s | 1 after 5 minutes in a row with no job waiting; then waits 300 s |
| `browser-check-worker` | 1 to 5 | the same as plain-check | the same |
| `first-check-worker` | 1 to 3 | 1 at 1 job waiting, 2 at 10; then waits 60 s | the same |

Before the migrations have run (the first apply of `up`), the minimum and maximum are 0. Each `up` sets every worker back to 1 task; under load, the alarms add the rest again within a few minutes. A worker being removed gets 120 s to finish its job before it is stopped.

To change a maximum or a step, set `worker_scaling` in `infra/env.auto.tfvars` with all three workers, then run `up` again:

```hcl
worker_scaling = {
  plain-check-worker   = { max = 20, add = [{ waiting = 10, tasks = 1 }, { waiting = 50, tasks = 2 }, { waiting = 200, tasks = 4 }] }
  browser-check-worker = { max = 5, add = [{ waiting = 10, tasks = 1 }, { waiting = 50, tasks = 2 }, { waiting = 200, tasks = 4 }] }
  first-check-worker   = { max = 3, add = [{ waiting = 1, tasks = 1 }, { waiting = 10, tasks = 2 }] }
}
```

Each entry can also set `scale_out_cooldown` (seconds, default 60), `scale_in_minutes` (default 5) and `scale_in_cooldown` (seconds, default 300).

The scaling alarms, `peekaboo-<worker>-scale-out` and `peekaboo-<worker>-scale-in`, send no email. To see scaling, open the ECS console, cluster `peekaboo`, the worker's service: its task count, and under "Service auto scaling" its policies and activity. The alarms are in the CloudWatch console. A scale-in alarm is usually in ALARM: that only means the worker is at its minimum.

On first use, Application Auto Scaling creates the service-linked role `AWSServiceRoleForApplicationAutoScaling_ECSService` itself; Terraform does not manage it. Your AWS user needs permission to create it (`iam:CreateServiceLinkedRole`), which `AdministratorAccess` includes.

### Checks without AWS

The Terraform is checked with mock providers, so no AWS account is needed. With Terraform installed, from the repo root:

```sh
terraform fmt -check -recursive infra
(cd infra/bootstrap && terraform init -backend=false && terraform validate && terraform test)
(cd infra/env && terraform init -backend=false && terraform validate && terraform test)
node --test infra/tests/*.test.mjs
```

## Load test

The load test seeds many Active Watches straight into the database, lets the scheduler and the workers check them against a shop of our own, and reports the Check rate and delay. It is not part of the test suite. Emails go to the [fake inbox](#fake-inbox).

- `load-test/compose.load-test.yaml` is an overlay of `compose.yaml`. It adds the load shop (`load-test/shop/server.mjs`) under 50 host names, `shop-001.load-shop` to `shop-050.load-shop`, and allows exactly those names in `ALLOWED_INTERNAL_HOSTS` of the API, the worker and both check workers. The scheduler keeps its real [pacing](#pacing), which allows 900 Watches per website. The overlay is generated: change `load-test/generate-compose.mjs`, then run `node load-test/generate-compose.mjs`.
- The load shop serves `GET /item/<n>` under every name, with the price in `<span id="price">`; see it at http://localhost:8082/item/1. `CHANGE_PERCENT` from your shell (0 to 100, default 1) makes every `round(100 / CHANGE_PERCENT)`-th item show the current 15-minute period too, so it changes every 15 minutes and Changes and Alerts are part of the load.
- The seed (`server/src/load-test-seed.ts`) runs only with `LOAD_TEST_SEED=yes`. It first checks that the load shop answers, then deletes the earlier load-test Users (Google subject `load-test-…`) with their Watches and history, then writes Users `load-test-0001`, … with 20 Watches each. Real Users are untouched. Settings: `WATCH_COUNT` (default 10000), `HOST_COUNT` (default 50, at most 50; Watches go round the hosts), `DUE_SPREAD_MINUTES` (default 15: the first due times are spread evenly over that time from now), `BROWSER_PERCENT` (default 10: every `round(100 / BROWSER_PERCENT)`-th Watch is read by browser), `LOAD_SHOP_DOMAIN` (default `load-shop`: the hosts are `shop-001.<domain>`, ...) and `LOAD_TEST_EMAIL` (default `load-{n}@load-test.invalid`: each User's email, `{n}` being its 4-digit number). The Baseline is the shop's fixed price, so a changing item finds a Change at its first Check.
- The report (`server/src/load-test-report.ts`) reads the database only, and only load-test Watches count. The window runs from `--since <time>` (default: when the seed ran) to now. It prints the Checks per minute by result and per second, the delay (saved minus due time) as p50, p95 and max overall and per reading method, the failure reasons, the Active Watches still overdue by over a minute, and the Alerts created and sent; then the same as one JSON line. With no Checks in the window it says so and exits with 1. `--judge-from <time>` also judges the Checks saved from that time to now, and ends the table with `Database verdict: PASS` or `FAIL` (the JSON's `judgement`): PASS needs at least 10.5 Checks per second, a p95 delay of at most 90 s, and at most 1% of the Active load-test Watches still overdue. The thresholds are `THRESHOLDS` in `server/src/load-test/report.ts`.

A small run, on your machine, with 1,000 Watches due over 5 minutes:

```sh
export COMPOSE_FILE=compose.yaml:load-test/compose.load-test.yaml
docker compose up --build -d
docker compose run --rm -e LOAD_TEST_SEED=yes -e WATCH_COUNT=1000 -e DUE_SPREAD_MINUTES=5 api node dist/load-test-seed.js
# Wait about 7 minutes, then:
docker compose run --rm api node dist/load-test-report.js
```

Read the delay against the scheduling: the seed makes the Watches due at once, and the scheduler runs once a minute, so these first ones wait up to 60 seconds for its run, then the [pacing](#pacing) delays each job by 0 to 59 seconds on purpose, and a value that differs waits 10 seconds more for its [second look](#second-look). So delays up to about 2 minutes are normal at first (a small run on a Mac, before the [look-ahead](#look-ahead), gave p50 62 s, p95 103 s, max 119 s). Later Checks are sent ahead and delivered at their due time, so their delay is mostly the time the workers take; a delay that keeps growing, or Watches still overdue, means the workers fall behind. If a number looks wrong, check with `docker compose ps -a` that no service has stopped: with 4 GB for Docker, one run had the Alert sender killed for lack of memory, so its Alerts stayed unsent until `docker compose up -d alert-sender`. At 10,000 Watches (the defaults) the stack must record about 11 Checks per second. The measurements of capacity are made on AWS.

The load-test Watches stay in your database and are checked every 15 minutes while the overlay is on. Without it, their pages are refused and they become Broken. To remove them, then go back to the normal stack:

```sh
docker compose exec db psql -U peekaboo -d peekaboo -c "delete from users where google_subject like 'load-test-%'"
unset COMPOSE_FILE
```

### Load test on AWS

`infra/load-test.sh` runs the same load test on the deployed environment, with production settings: nothing is exempt from the [address check](#internal-addresses), and the workers keep their security group. The load shop runs as a public ECS task (port 8080 open to anyone, while the test runs), and the Watches name it through [sslip.io](https://sslip.io), a free DNS service where `shop-001.3-80-1-2.sslip.io` is `3.80.1.2`. Alerts go through SES to its mailbox simulator, `success+0001@simulator.amazonses.com`, ..., which accepts them and delivers nothing. The Terraform is behind the variable `load_test` (default `false`), in `infra/env/load-test.tf`.

```sh
infra/env.sh up                # the commit to measure
infra/load-test.sh start       # type "yes": adds the load shop, checks that its first page loads
infra/load-test.sh seed        # 10,000 Active Watches, first due over 15 minutes
# Wait 1 hour, then:
infra/load-test.sh report      # PASS or FAIL, also saved in infra/.load-test/
infra/load-test.sh stop        # type "yes": removes the load shop and the load-test tasks
infra/env.sh down
infra/load-test.sh leftovers   # must say "Nothing left"
```

- `start` and `stop` apply like the last step of `up`, with the image that runs and `infra/env.auto.tfvars`, and `load_test` on or off. `stop` is safe to run twice. Both, and `seed` and `report`, refuse while the environment is down. `start` waits for the load shop, then checks from your machine that `http://shop-001.<ip-with-dashes>.sslip.io:8080/item/1` loads; if not, check that sslip.io answers (`dig +short shop-001.<ip-with-dashes>.sslip.io`).
- `seed` runs the seed as a one-off task (API image, "app" security group) with the defaults above and `LOAD_SHOP_DOMAIN=<ip-with-dashes>.sslip.io`, which checks the shop again from inside AWS before it writes anything. It prints the task's log and keeps the seed time and the shop's IP in `infra/.load-test/state` (git-ignored). The load shop's `CHANGE_PERCENT` is `load_shop_change_percent` (default 1).
- `report` refuses until 15 minutes after the seed, and is meant for about an hour after it. It runs the database report with `--judge-from` the seed time + 15 minutes, so the run is judged on its last 45 minutes, and prints, from AWS: the jobs waiting and the age of the oldest job on each queue, for each minute since the seed (CloudWatch, the most in each minute); the scaling activity of each worker (the task counts that scaling set, which may include earlier runs) and its running and desired tasks now; and the most jobs at once on each `-dead` queue since the judged window started. **Overall: PASS** needs the database's PASS and no dead-letter job. It warns if the shop's IP has changed since the seed (a replaced task gets a new one, and every Check then fails): seed again. Everything it prints is saved in `infra/.load-test/report-<time>.txt`.
- `leftovers` lists any `peekaboo` ECS cluster, RDS instance or SQS queue in `eu-north-1` with the time, and exits with 1 if there is one. A deleted queue or database can show for a minute or two: run it again.

Don't run `infra/env.sh up` during the run: it applies without `load_test`, which removes the load shop. Leave the [alarms](#alarms) on and note any that go off. To try other scaling, change `worker_scaling` in `infra/env.auto.tfvars`, run `start` again, which applies it, then `seed` again.

**Cost:** on top of the environment itself, the workers cost at most about $0.35 an hour (all 18 tasks at their maximum, with their public IPs; see [Cost](#cloud-environment)), the load shop about $0.02 an hour, and the Alerts a few cents: the simulator bills them like normal emails, about 400 an hour at `CHANGE_PERCENT` 1. In the SES sandbox the daily sending quota may hold Alerts back, so they retry; whether simulator emails count against it is not confirmed.

## Tests

From the repo root, with Node 24 and the [LocalStack token](#localstack-token):

```sh
npm ci
npx playwright install chromium
node --test --test-concurrency=1 "tests/*.test.mjs"
```

Stop the service first and move any `.env` file aside. The tests use ports 3000, 5432, 4566, 8025, 8081, 8082, 8083 and 8084 and their own database, so your data is kept. They start the whole service and call it from outside the containers. The first Check tests (`tests/18-first-check.test.mjs`) also start a fake shop, a small server in `tests/fake-shop` that serves the pages they set (`tests/compose.fake-shop.yaml` adds it to the Compose stack). The browser tests (`tests/41-browser-first-check.test.mjs`) add a second one, `tests/step-shop` (`tests/compose.step-shop.yaml`, port 8082). `tests/42-browser-page-cases.test.mjs` and the tests of scheduled browser Checks (`tests/43` to `tests/45`) use it too. The tests of address blocking (`tests/47-internal-addresses.test.mjs`) add `tests/compose.internal-net.yaml`: a server that must never be reached, and one on a network of its own with an address that counts as public (the subnets `11.22.33.0/24` and `169.254.77.0/24` must be free in Docker). `tests/61-load-test.test.mjs` runs a [load test](#load-test) of 20 Watches with the load shop (port 8082). `tests/48-slow-lookups.test.mjs` gives the API and then the worker a resolver that does not answer (`tests/compose.slow-dns.yaml` and `tests/compose.slow-dns-worker.yaml`, subnet `11.22.34.0/24`). All tests also need `openssl` and internet access, to check that the real Google check refuses tokens. A full run takes about 25 minutes.

## CI

GitHub Actions runs the type check, the build and all tests on a pull request, when it is opened and on each push to it ([workflow](.github/workflows/tests.yml)). A pull request that changes only Markdown files, `docs/` or `.claude/` is skipped. Nothing runs after a merge; to test a branch such as `main`, start the workflow by hand with `gh workflow run tests.yml --ref main`. A newer run for the same pull request or branch cancels the one in progress.

The tests run in twelve groups at the same time, each on its own machine, so a run shows twelve checks and all of them must pass. A file goes to a group by its number: the number modulo 12, with the multiples of 12 in group 12. A new test file joins a group by its number, with no list to edit. The split does not weigh slow files, so rename a file only if one group gets much slower than the others. Each group is limited to 45 minutes.

The workflow reads a LocalStack CI token from the repository secret `LOCALSTACK_AUTH_TOKEN`.

A pull request that changes `infra/` runs the [Terraform workflow](.github/workflows/terraform.yml), and one that changes only `infra/` skips the tests above. That workflow runs `terraform fmt`, `validate` and `test` in both `infra/` folders, and the tests of `infra/env.sh` ([Checks without AWS](#checks-without-aws)). It needs no AWS credentials.

## Data

Data survives `docker compose down`. To wipe it:

```sh
docker compose down -v
```
