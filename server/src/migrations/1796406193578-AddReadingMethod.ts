import { MigrationInterface, QueryRunner } from "typeorm";

export class AddReadingMethod1796406193578 implements MigrationInterface {
    name = 'AddReadingMethod1796406193578'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watches" ADD "reading_method" text`);
        await queryRunner.query(`ALTER TABLE "watches" ADD CONSTRAINT "CHK_da98dac4ca8dee9860f8941670" CHECK ("reading_method" IN ('plain', 'browser'))`);
        // Added by hand: every value so far was read with a plain request.
        await queryRunner.query(`UPDATE "watches" SET "reading_method" = 'plain' WHERE "observed_value" IS NOT NULL OR "baseline" IS NOT NULL`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watches" DROP CONSTRAINT "CHK_da98dac4ca8dee9860f8941670"`);
        await queryRunner.query(`ALTER TABLE "watches" DROP COLUMN "reading_method"`);
    }

}
