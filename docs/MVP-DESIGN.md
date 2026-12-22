# Peekaboo MVP design

Status: **approved** (2026-11-28). Terms are defined in [GLOSSARY.md](../GLOSSARY.md).

## Product

A Chrome extension user picks an element on a public web page and gets an email when its visible text changes.

| In the MVP | Not in the MVP |
|---|---|
| Public pages, including JavaScript-rendered ones | Logged-in pages |
| Any site, best effort (Amazon not required) | Anti-bot evasion |
| Visible text comparison | Typed values, price ranges |
| 15 minute interval, stored per Watch | 1 minute interval |
| Email Alerts | Web Push (first extension) |
| Create, confirm, list, delete | Edit, pause, recovery of Broken Watches |
| Deterministic code only ([ADR 0001](adr/0001-no-ai-in-server-logic.md)) | AI element matching, selector fallback |

Design target: 10,000 active Watches (about 11 Checks per second).

## Architecture

A job scheduler with one kind of work so far: checking a page.

```
Extension ──► API (Jobs Service) ──── jobs, executions ───► Postgres (RDS)
               └─► first-check queue ─┐                        ▲   ▲   ▲
                                      │                        │   │   │
Scheduler ◄── executions due within 5 min ─────────────────────┘   │   │
   ├─► first-check queue ─────────────┤                            │   │
   ├─► plain-check queue ─────────────┤   (delayed until due)      │   │
   └─► browser-check queue ───────────┤                            │   │
                                      ▼                            │   │
          Worker pools (one per queue) ──► task ──► website        │   │
             └──── execution status, results, Alerts ──────────────┘   │
                                                                       │
                        Alert sender ──── outbox ──────────────────────┘
                           └─► SES ──► user

Each queue has a dead-letter queue.
```

| Part | Role |
|---|---|
| Jobs (`jobs`) | What to run: task, parameters, interval (none for a one-off job), queue, rate-limit key, status |
| Executions (`job_executions`) | Each run of a job: due time, status (pending, queued, running, retrying, succeeded, failed, skipped), attempt, worker |
| Jobs Service | Creates a job with its first execution; the API calls it when a Watch is created or confirmed |
| Scheduler | Every minute, sends the executions due within its look-ahead to their queue, delayed until due, and plans the next run of each recurring job |
| Worker pools | One per queue, generic: run the execution's task, record its outcome, retry with backoff |
| Tasks | `first-check` (one-off) and `page-check` (every 15 minutes); a new kind of work is a new task |

One NestJS and TypeScript codebase, run as separate ECS Fargate services: API, scheduler, the three worker pools, Alert sender. See [ADR 0002](adr/0002-checks-as-jobs-of-a-job-scheduler.md).

## Flows

### Create a Watch
1. The extension builds one selector (ID or data attribute preferred over position) and also saves the other candidate selectors for later use.
2. The API checks the user's limits while locking the user row: 20 Pending or Active Watches, 10 creations per hour.
3. It saves a Pending Watch with a one-off `first-check` job and its execution, and sends the execution to the first-check queue. If sending fails, the request fails.
4. A worker tries a plain request, and uses the browser if the element is not there. The method is then fixed for the Watch.
5. The extension polls until the value is ready. The user confirms, and the Watch becomes Active with that Baseline and gets a recurring `page-check` job, first due at a random time within 15 minutes. If the value cannot be read, the user is told why.

### Schedule
Runs every minute.
1. Claim the minute in a one-row scheduler record, so only one scheduler works per minute.
2. In small batches, each in its own transaction: lock planned executions of active jobs due within the look-ahead (5 minutes) with `FOR UPDATE SKIP LOCKED`, oldest first. A partial index on the due time of planned executions finds them.
3. Take at most 60 per website per run, with SQS delays of 0 to 59 seconds.
4. Send each to its job's queue, delayed until its due time; mark it queued and plan the job's next execution, then commit.

A message carries only the execution's ID and attempt; the execution holds the original due time. A crash after sending causes a duplicate, never a lost Check. `idle_in_transaction_session_timeout` and a send timeout bound the transaction.

### Check
1. Load the page and read the element, using the Watch's method. The selector must match exactly one element.
2. If the text differs from the Baseline, wait 10 seconds and load again.
3. In one transaction: lock the job, then the execution, then the Watch; ignore the execution if it was handled already or is not newer than the job's last run, insert the Check (unique on `watch_id, due_at`), then apply the result and the execution's status.
4. Delete the message from the queue.

| Result | Effect |
|---|---|
| Same as Baseline | Execution succeeded; the next starts again at attempt 1 |
| Differs on both looks | Save a Change with the latest value, update the Baseline, add an Alert |
| Back to Baseline on the second look | Nothing changes |
| Page problem (either look) | Failure: the execution is retried after 15 min, 1 h, 4 h, 12 h; the 5th in a row fails the job, makes the Watch Broken and adds an Alert with the reason |
| Our own error | Nothing saved; SQS redelivers, then dead-letter queue and operator alarm |

Failures are classified as page gone, blocked, unreachable or element not found. A timeout counts as a page problem.

Text cleanup: collapse whitespace and trim.

### Send Alerts
One Alert per transaction: lock an unsent row with `SKIP LOCKED`, send through SES, mark it sent, commit. Time and retry limits apply. A crash between sending and committing sends a duplicate, which is accepted.

## Data

| Table | Holds | Retention |
|---|---|---|
| `users` | Google identity, limits | |
| `watches` | URL, selectors, method, Baseline, status | Until deleted |
| `jobs` | Task, parameters, interval, queue, rate-limit key, status, last run | Life of the Watch; one-off jobs 7 days |
| `job_executions` | Job, due time, status, attempt, worker, error, times | Planned ones until run; others 7 days |
| `checks` | Watch, due time, result, value | 7 days, deleted in small batches |
| `changes` | Old value, new value, time | Life of the Watch |
| `alerts` | Watch, type, sent time, attempts | Life of the Watch |
| scheduler record | Last run | One row |

Deleting a Watch erases its rows.

## Security and limits
- Sign in with Google; the backend issues its own tokens.
- SSRF: address checks in code (including redirects and browser requests) and network rules.
- Page load: 30 seconds, 5 MB page, no images, video or fonts, fresh browser context per Check, browser restart every 100 pages.
- Job visibility timeout: 2 minutes.

## Operations
- Terraform, with state in S3. AWS runs temporarily and is removed when idle.
- GitHub Actions: tests on every push, manual deploy.
- CloudWatch alarms: oldest job age, dead-letter messages, spike in Changes or Failures, unsent Alerts, scheduler not running. A manual switch pauses the Alert sender.
- Load test against a fake shop with many hostnames, an SSRF exception for that site only, and a fake email sender.

## Defaults
1. Pending Watches are deleted after 24 hours.
2. A worker drops a job whose Watch was deleted.
3. Outdated jobs are skipped when workers fall behind.
4. First due times are spread randomly; all due times use the database clock.
5. The scheduler also deletes old Checks.
6. Page text is escaped in emails.
7. One repository holding the server, extension and Terraform.

## Build stages (proposed)

| Stage | Delivers | Done when |
|---|---|---|
| 1. Skeleton | Repository, Docker setup with Postgres and a local queue, tests in GitHub Actions | One command starts everything locally |
| 2. Core loop | API, first Check, scheduler, plain-request worker, safe result transaction, outbox with a fake sender | A changed test page produces one Alert, including with duplicate jobs |
| 3. Extension | Sign-in, element picker, confirm, list, delete | A Watch can be created from Chrome |
| 4. Real pages and email | Browser worker, SES sender | A JavaScript page change arrives by email |
| 5. Failures and protection | Backoff, Broken, SSRF defences, page and user limits, pacing, history cleanup | Each failure case has a test |
| 6. AWS | Terraform, deploy, alarms | The system runs on AWS and can be removed |
| 7. Load test | Fake shop, measurements | Capacity at 10,000 Watches is measured |

Nothing is deployed publicly before stage 5 is complete.

## Known limitations
- A position-only selector can read the wrong item.
- A glitch lasting over 10 seconds is reported as a Change.
- The per-website limit is approximate: backlogs, first Checks, second looks and redeliveries can exceed it.
- A website can have at most 900 Watches checked every 15 minutes.
- A page that always crashes a worker never becomes Broken.
- Postgres is a single point of failure.

## Open items
- Scale discussion beyond 10,000 Watches.
- SES needs a verified domain and approval to leave its sandbox.
- AWS cost has not been estimated in detail.
- Token lifetimes, account deletion and email unsubscribe have not been discussed.
