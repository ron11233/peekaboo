import { MigrationInterface, QueryRunner } from "typeorm";

// The job scheduler: jobs and their executions take over the scheduling columns of watches.
export class AddJobScheduler1797946562109 implements MigrationInterface {
    name = 'AddJobScheduler1797946562109'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "jobs" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "task_id" text NOT NULL, "user_id" uuid NOT NULL, "params" jsonb NOT NULL DEFAULT '{}', "interval_minutes" integer, "queue" text NOT NULL, "rate_limit_key" text, "status" text NOT NULL DEFAULT 'active', "last_run_at" TIMESTAMP WITH TIME ZONE, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "CHK_c2558c391382d1e4875cb8ee36" CHECK ("interval_minutes" IS NULL OR "interval_minutes" > 0), CONSTRAINT "CHK_d6d3c51d3d15ce4e80d793f8d9" CHECK ("status" IN ('active', 'done', 'failed')), CONSTRAINT "PK_cf0a6c42b72fcc7f7c237def345" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_9027c8f0ba75fbc1ac46647d04" ON "jobs"  ("user_id") `);
        await queryRunner.query(`CREATE TABLE "job_executions" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "job_id" uuid NOT NULL, "user_id" uuid NOT NULL, "scheduled_at" TIMESTAMP WITH TIME ZONE NOT NULL, "status" text NOT NULL DEFAULT 'pending', "attempt" integer NOT NULL DEFAULT '1', "worker_id" text, "error" text, "queued_at" TIMESTAMP WITH TIME ZONE, "started_at" TIMESTAMP WITH TIME ZONE, "finished_at" TIMESTAMP WITH TIME ZONE, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_072fe61de912652b87f5241ec07" UNIQUE ("job_id", "scheduled_at"), CONSTRAINT "CHK_b3461a8e4aee7d888df4d52ed1" CHECK ("attempt" >= 1), CONSTRAINT "CHK_d0181341c4e4efbbc460aa4730" CHECK ("status" IN ('pending', 'queued', 'running', 'retrying', 'succeeded', 'failed', 'skipped')), CONSTRAINT "PK_8065e5e94f2131484c1af3c8553" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_3d8444804ffed4f39df4713a6a" ON "job_executions"  ("job_id") `);
        await queryRunner.query(`CREATE INDEX "IDX_job_executions_created_at" ON "job_executions"  ("created_at") `);
        await queryRunner.query(`CREATE INDEX "IDX_job_executions_due" ON "job_executions"  ("scheduled_at") WHERE "status" IN ('pending', 'retrying')`);
        await queryRunner.query(`ALTER TABLE "jobs" ADD CONSTRAINT "FK_9027c8f0ba75fbc1ac46647d043" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "job_executions" ADD CONSTRAINT "FK_3d8444804ffed4f39df4713a6a7" FOREIGN KEY ("job_id") REFERENCES "jobs"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        // Written by hand: jobs are found by what their params contain, for example one Watch.
        await queryRunner.query(`CREATE INDEX "IDX_jobs_params" ON "jobs" USING gin ("params" jsonb_path_ops)`);
        // Written by hand: the existing Watches get their jobs. An Active Watch gets its page-check
        // job, with its execution due at its next due time, as the attempt after its Failures in a
        // row, and its last used due time. A Broken one gets a failed job. A Pending one still waiting for its first value gets a
        // first-check job, due now, which the scheduler sends: the message sent for it before has the
        // old form and is dropped.
        await queryRunner.query(`INSERT INTO jobs (task_id, user_id, params, interval_minutes, queue, rate_limit_key, status, last_run_at)
            SELECT 'page-check', user_id, jsonb_build_object('watchId', id), 15,
                CASE reading_method WHEN 'browser' THEN 'browser-check' ELSE 'plain-check' END,
                coalesce(website, page_address), CASE status WHEN 'broken' THEN 'failed' ELSE 'active' END, last_used_due_at
            FROM watches WHERE status IN ('active', 'broken')`);
        await queryRunner.query(`INSERT INTO job_executions (job_id, user_id, scheduled_at, status, attempt)
            SELECT j.id, w.user_id, coalesce(w.next_due_at, now()),
                CASE WHEN w.failure_count > 0 THEN 'retrying' ELSE 'pending' END, least(w.failure_count, 4) + 1
            FROM watches w JOIN jobs j ON j.params @> jsonb_build_object('watchId', w.id) AND j.task_id = 'page-check'
            WHERE w.status = 'active'`);
        await queryRunner.query(`WITH waiting AS (
                SELECT id, user_id FROM watches
                WHERE status = 'pending' AND observed_value IS NULL AND failure_reason IS NULL),
            created AS (
                INSERT INTO jobs (task_id, user_id, params, queue)
                SELECT 'first-check', user_id, jsonb_build_object('watchId', id), 'first-check' FROM waiting
                RETURNING id, user_id)
            INSERT INTO job_executions (job_id, user_id, scheduled_at) SELECT id, user_id, now() FROM created`);
        await queryRunner.query(`DROP INDEX "public"."IDX_watches_active_due"`);
        await queryRunner.query(`ALTER TABLE "watches" DROP COLUMN "next_due_at"`);
        await queryRunner.query(`ALTER TABLE "watches" DROP COLUMN "last_used_due_at"`);
        await queryRunner.query(`ALTER TABLE "watches" DROP COLUMN "failure_count"`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "job_executions" DROP CONSTRAINT "FK_3d8444804ffed4f39df4713a6a7"`);
        await queryRunner.query(`ALTER TABLE "jobs" DROP CONSTRAINT "FK_9027c8f0ba75fbc1ac46647d043"`);
        await queryRunner.query(`ALTER TABLE "watches" ADD "failure_count" integer NOT NULL DEFAULT '0'`);
        await queryRunner.query(`ALTER TABLE "watches" ADD "last_used_due_at" TIMESTAMP WITH TIME ZONE`);
        await queryRunner.query(`ALTER TABLE "watches" ADD "next_due_at" TIMESTAMP WITH TIME ZONE`);
        // Written by hand: an Active Watch takes back the time and attempt of its planned execution.
        await queryRunner.query(`UPDATE watches w SET last_used_due_at = j.last_run_at
            FROM jobs j WHERE j.task_id = 'page-check' AND j.params @> jsonb_build_object('watchId', w.id)`);
        await queryRunner.query(`UPDATE watches w SET next_due_at = e.scheduled_at, failure_count = e.attempt - 1
            FROM jobs j JOIN job_executions e ON e.job_id = j.id AND e.status IN ('pending', 'retrying')
            WHERE j.task_id = 'page-check' AND j.params @> jsonb_build_object('watchId', w.id) AND w.status = 'active'`);
        await queryRunner.query(`UPDATE watches SET next_due_at = now() WHERE status = 'active' AND next_due_at IS NULL`);
        // A Watch is Broken at its 5th Failure in a row.
        await queryRunner.query(`UPDATE watches SET failure_count = 5 WHERE status = 'broken'`);
        await queryRunner.query(`DROP INDEX "public"."IDX_jobs_params"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_job_executions_due"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_job_executions_created_at"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_3d8444804ffed4f39df4713a6a"`);
        await queryRunner.query(`DROP TABLE "job_executions"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_9027c8f0ba75fbc1ac46647d04"`);
        await queryRunner.query(`DROP TABLE "jobs"`);
        await queryRunner.query(`CREATE INDEX "IDX_watches_active_due" ON "watches" USING btree ("next_due_at") WHERE (status = 'active'::text)`);
    }

}
