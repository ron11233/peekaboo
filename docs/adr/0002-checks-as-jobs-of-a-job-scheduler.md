# Checks run as jobs of a general job scheduler

Checks were scheduled from columns on the Watch (`next_due_at`, `failure_count`, `last_used_due_at`), and each kind of work had its own scheduler code. We replaced this with the shape of a general job scheduler: a `jobs` table (what to run: task, parameters, interval, queue, rate-limit key), a `job_executions` table (each run: due time, status, attempt, worker), a scheduler that sends executions due within a look-ahead to SQS delayed until their due time, and generic worker pools that hand each execution to a task. Peekaboo has only one kind of work today, checking a page, but a new kind (a digest email, a cleanup, a different check) is now a new task, not a new scheduler, and every run leaves a record of when, where and how it ended.

## Considered Options

- **Keep the schedule on the Watch.** Fewer tables and joins, and enough for one kind of work. Rejected: each new kind of work would need its own columns and its own scheduler, and there was no history of runs to debug or measure.
- **DynamoDB with a time-bucket partition key**, as in the common job scheduler design. Rejected: the rest of the data is in Postgres, and moving a job and its Watch in one transaction matters more than write throughput at our size. A partial index on the due time of planned executions plays the role of the time bucket.

## Consequences

- The scheduler sends up to 5 minutes ahead (`SCHEDULER_LOOKAHEAD_SECONDS`) and SQS holds the message until due, so a late or slow scheduler run no longer makes Checks late. SQS can delay a message at most 15 minutes, which caps the look-ahead.
- Retries live on the execution (status `retrying`, attempt + 1, a later due time), not in a counter on the Watch. The Failures in a row are the attempt of the planned execution, less 1.
- `jobs.last_run_at` is a watermark: an execution not newer than it is outdated and records nothing. With it, an older execution delivered late can't overwrite a newer result.
- The process that reads the planned executions keeps the name **scheduler**, not "watcher" as in the usual diagrams, so that it is not confused with a **Watch**.
- Jobs point at their Watch through their parameters (`{"watchId"}`), not a foreign key, so the job tables know nothing of Watches. Deleting a Watch deletes its jobs in the same transaction.
