import { MigrationInterface, QueryRunner } from "typeorm";

export class CreateWatches1796114767865 implements MigrationInterface {
    name = 'CreateWatches1796114767865'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "watches" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "user_id" uuid NOT NULL, "page_address" text NOT NULL, "selector" text NOT NULL, "alternative_selectors" text array NOT NULL, "status" text NOT NULL DEFAULT 'pending', "observed_value" text, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "CHK_90dd91d5af1b7a2d3f6a575975" CHECK ("status" IN ('pending', 'active', 'broken')), CONSTRAINT "PK_c5e1fa5d29486c3bdada54343b3" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_6a60edeba6e48e32ba6fb629cd" ON "watches"  ("user_id") `);
        await queryRunner.query(`ALTER TABLE "watches" ADD CONSTRAINT "FK_6a60edeba6e48e32ba6fb629cd1" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watches" DROP CONSTRAINT "FK_6a60edeba6e48e32ba6fb629cd1"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_6a60edeba6e48e32ba6fb629cd"`);
        await queryRunner.query(`DROP TABLE "watches"`);
    }

}
