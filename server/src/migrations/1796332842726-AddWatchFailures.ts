import { MigrationInterface, QueryRunner } from "typeorm";

export class AddWatchFailures1796332842726 implements MigrationInterface {
    name = 'AddWatchFailures1796332842726'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "alerts" DROP CONSTRAINT "CHK_16f53f2977b15385bf3f53dd53"`);
        await queryRunner.query(`ALTER TABLE "watches" ADD "failure_count" integer NOT NULL DEFAULT '0'`);
        await queryRunner.query(`ALTER TABLE "alerts" DROP CONSTRAINT "FK_3f0c317d726ad487ae9cee080aa"`);
        await queryRunner.query(`ALTER TABLE "alerts" ALTER COLUMN "change_id" DROP NOT NULL`);
        await queryRunner.query(`CREATE UNIQUE INDEX "IDX_alerts_broken" ON "alerts"  ("watch_id") WHERE "type" = 'broken'`);
        await queryRunner.query(`ALTER TABLE "alerts" ADD CONSTRAINT "CHK_110871eb82a4f4fbf3dfa49696" CHECK (("type" = 'change') = ("change_id" IS NOT NULL))`);
        await queryRunner.query(`ALTER TABLE "alerts" ADD CONSTRAINT "CHK_3e6675f23e7b5766e6afaf96d3" CHECK ("type" IN ('change', 'broken'))`);
        await queryRunner.query(`ALTER TABLE "alerts" ADD CONSTRAINT "FK_3f0c317d726ad487ae9cee080aa" FOREIGN KEY ("change_id") REFERENCES "changes"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "alerts" DROP CONSTRAINT "FK_3f0c317d726ad487ae9cee080aa"`);
        await queryRunner.query(`ALTER TABLE "alerts" DROP CONSTRAINT "CHK_3e6675f23e7b5766e6afaf96d3"`);
        await queryRunner.query(`ALTER TABLE "alerts" DROP CONSTRAINT "CHK_110871eb82a4f4fbf3dfa49696"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_alerts_broken"`);
        await queryRunner.query(`ALTER TABLE "alerts" ALTER COLUMN "change_id" SET NOT NULL`);
        await queryRunner.query(`ALTER TABLE "alerts" ADD CONSTRAINT "FK_3f0c317d726ad487ae9cee080aa" FOREIGN KEY ("change_id") REFERENCES "changes"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
        await queryRunner.query(`ALTER TABLE "watches" DROP COLUMN "failure_count"`);
        await queryRunner.query(`ALTER TABLE "alerts" ADD CONSTRAINT "CHK_16f53f2977b15385bf3f53dd53" CHECK ((type = 'change'::text))`);
    }

}
