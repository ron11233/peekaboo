import { MigrationInterface, QueryRunner } from "typeorm";

export class AddLastUsedDueAt1796290198605 implements MigrationInterface {
    name = 'AddLastUsedDueAt1796290198605'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watches" ADD "last_used_due_at" TIMESTAMP WITH TIME ZONE`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watches" DROP COLUMN "last_used_due_at"`);
    }

}
