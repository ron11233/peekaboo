import { MigrationInterface, QueryRunner } from "typeorm";

export class ConfirmWatch1796136866925 implements MigrationInterface {
    name = 'ConfirmWatch1796136866925'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watches" ADD "baseline" text`);
        await queryRunner.query(`ALTER TABLE "watches" ADD "confirmed_at" TIMESTAMP WITH TIME ZONE`);
        await queryRunner.query(`ALTER TABLE "watches" ADD "next_due_at" TIMESTAMP WITH TIME ZONE`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watches" DROP COLUMN "next_due_at"`);
        await queryRunner.query(`ALTER TABLE "watches" DROP COLUMN "confirmed_at"`);
        await queryRunner.query(`ALTER TABLE "watches" DROP COLUMN "baseline"`);
    }

}
