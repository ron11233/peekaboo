import { MigrationInterface, QueryRunner } from "typeorm";

export class AddCleanupIndexes1796565454804 implements MigrationInterface {
    name = 'AddCleanupIndexes1796565454804'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE INDEX "IDX_watches_pending_created" ON "watches"  ("created_at") WHERE "status" = 'pending'`);
        await queryRunner.query(`CREATE INDEX "IDX_checks_created_at" ON "checks"  ("created_at") `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX "public"."IDX_checks_created_at"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_watches_pending_created"`);
    }

}
