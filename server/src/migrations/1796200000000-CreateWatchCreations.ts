import { MigrationInterface, QueryRunner } from "typeorm";

export class CreateWatchCreations1796200000000 implements MigrationInterface {
    name = 'CreateWatchCreations1796200000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TABLE "watch_creations" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "user_id" uuid NOT NULL, "watch_id" uuid NOT NULL, "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_b4b7c5234ef23e580893b343469" PRIMARY KEY ("id"))`);
        await queryRunner.query(`CREATE INDEX "IDX_2535feb42b378951fe6d8e8eae" ON "watch_creations"  ("user_id", "created_at") `);
        await queryRunner.query(`ALTER TABLE "watch_creations" ADD CONSTRAINT "FK_979f4bd97abb7956918d9f85b70" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watch_creations" DROP CONSTRAINT "FK_979f4bd97abb7956918d9f85b70"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_2535feb42b378951fe6d8e8eae"`);
        await queryRunner.query(`DROP TABLE "watch_creations"`);
    }

}
