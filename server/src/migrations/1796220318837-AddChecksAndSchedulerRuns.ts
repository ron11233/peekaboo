import { MigrationInterface, QueryRunner } from "typeorm";

export class AddChecksAndSchedulerRuns1796220318837 implements MigrationInterface {
    name = 'AddChecksAndSchedulerRuns1796220318837'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "scheduler_runs" ("id" smallint NOT NULL, "last_minute" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "CHK_f6e1202e108e108295c7af4c95" CHECK ("id" = 1), CONSTRAINT "PK_550b2024879eb3cb8ef2c9f832b" PRIMARY KEY ("id"))`);
        // The one row of the scheduler record, with a minute in the past.
        await queryRunner.query(`INSERT INTO "scheduler_runs" ("id", "last_minute") VALUES (1, '2000-01-01T00:00:00Z')`);
        await queryRunner.query(`CREATE TABLE "checks" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "watch_id" uuid NOT NULL, "due_at" TIMESTAMP WITH TIME ZONE NOT NULL, "result" text NOT NULL, "value" text, "failure_reason" text, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_0974d675b90ff932aa09dfb7d93" UNIQUE ("watch_id", "due_at"), CONSTRAINT "CHK_af8e22b9ba9960ce9ee6a2e219" CHECK ("failure_reason" IN ('page_gone', 'blocked', 'unreachable', 'element_not_found', 'value_too_long')), CONSTRAINT "CHK_b7f86f9aadee036854efc0a23e" CHECK ("result" IN ('unchanged', 'changed', 'failed')), CONSTRAINT "PK_5b78bc7432d3654a701ca5f35e5" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_watches_active_due" ON "watches"  ("next_due_at") WHERE "status" = 'active'`);
        await queryRunner.query(`ALTER TABLE "checks" ADD CONSTRAINT "FK_1493784378635603e95262bce42" FOREIGN KEY ("watch_id") REFERENCES "watches"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "checks" DROP CONSTRAINT "FK_1493784378635603e95262bce42"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_watches_active_due"`);
        await queryRunner.query(`DROP TABLE "checks"`);
        await queryRunner.query(`DROP TABLE "scheduler_runs"`);
    }

}
