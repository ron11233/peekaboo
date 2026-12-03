import { MigrationInterface, QueryRunner } from "typeorm";

export class AddAlertRetries1796319468360 implements MigrationInterface {
    name = 'AddAlertRetries1796319468360'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "alerts" ADD "attempts" integer NOT NULL DEFAULT '0'`);
        await queryRunner.query(`ALTER TABLE "alerts" ADD "next_attempt_at" TIMESTAMP WITH TIME ZONE`);
        await queryRunner.query(`ALTER TABLE "alerts" ADD "set_aside_at" TIMESTAMP WITH TIME ZONE`);
        await queryRunner.query(`ALTER TABLE "alerts" ADD "last_error" text`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "alerts" DROP COLUMN "last_error"`);
        await queryRunner.query(`ALTER TABLE "alerts" DROP COLUMN "set_aside_at"`);
        await queryRunner.query(`ALTER TABLE "alerts" DROP COLUMN "next_attempt_at"`);
        await queryRunner.query(`ALTER TABLE "alerts" DROP COLUMN "attempts"`);
    }

}
