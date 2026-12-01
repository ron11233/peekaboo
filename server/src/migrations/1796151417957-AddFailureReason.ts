import { MigrationInterface, QueryRunner } from "typeorm";

export class AddFailureReason1796151417957 implements MigrationInterface {
    name = 'AddFailureReason1796151417957'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watches" ADD "failure_reason" text`);
        await queryRunner.query(`ALTER TABLE "watches" ADD CONSTRAINT "CHK_249076e7794974518d60541ab1" CHECK ("failure_reason" IN ('page_gone', 'blocked', 'unreachable', 'element_not_found', 'value_too_long'))`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watches" DROP CONSTRAINT "CHK_249076e7794974518d60541ab1"`);
        await queryRunner.query(`ALTER TABLE "watches" DROP COLUMN "failure_reason"`);
    }

}
