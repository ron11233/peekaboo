import { MigrationInterface, QueryRunner } from "typeorm";

export class AddChanges1796231606168 implements MigrationInterface {
    name = 'AddChanges1796231606168'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "changes" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "watch_id" uuid NOT NULL, "old_value" text NOT NULL, "new_value" text NOT NULL, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_ee28fdddd557d6e0d4949a9741f" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_23a2deab9201dfbfb82625ac3d" ON "changes"  ("watch_id", "created_at") `);
        await queryRunner.query(`ALTER TABLE "changes" ADD CONSTRAINT "FK_41c364e2d1464dd6b6c07ec4f10" FOREIGN KEY ("watch_id") REFERENCES "watches"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "changes" DROP CONSTRAINT "FK_41c364e2d1464dd6b6c07ec4f10"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_23a2deab9201dfbfb82625ac3d"`);
        await queryRunner.query(`DROP TABLE "changes"`);
    }

}
