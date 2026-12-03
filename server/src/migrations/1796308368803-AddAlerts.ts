import { MigrationInterface, QueryRunner } from "typeorm";

export class AddAlerts1796308368803 implements MigrationInterface {
    name = 'AddAlerts1796308368803'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "alerts" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "watch_id" uuid NOT NULL, "type" text NOT NULL, "change_id" uuid NOT NULL, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "sent_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "UQ_3f0c317d726ad487ae9cee080aa" UNIQUE ("change_id"), CONSTRAINT "CHK_16f53f2977b15385bf3f53dd53" CHECK ("type" IN ('change')), CONSTRAINT "PK_60f895662df096bfcdfab7f4b96" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_6ab3ae9e85705516a7263fc6ce" ON "alerts"  ("watch_id") `);
        await queryRunner.query(`CREATE INDEX "IDX_alerts_unsent" ON "alerts"  ("created_at") WHERE "sent_at" IS NULL`);
        await queryRunner.query(`ALTER TABLE "alerts" ADD CONSTRAINT "FK_6ab3ae9e85705516a7263fc6ce3" FOREIGN KEY ("watch_id") REFERENCES "watches"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "alerts" ADD CONSTRAINT "FK_3f0c317d726ad487ae9cee080aa" FOREIGN KEY ("change_id") REFERENCES "changes"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "alerts" DROP CONSTRAINT "FK_3f0c317d726ad487ae9cee080aa"`);
        await queryRunner.query(`ALTER TABLE "alerts" DROP CONSTRAINT "FK_6ab3ae9e85705516a7263fc6ce3"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_alerts_unsent"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_6ab3ae9e85705516a7263fc6ce"`);
        await queryRunner.query(`DROP TABLE "alerts"`);
    }

}
