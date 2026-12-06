import { MigrationInterface, QueryRunner } from "typeorm";

export class AddPageTooLarge1796548458595 implements MigrationInterface {
    name = 'AddPageTooLarge1796548458595'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watches" DROP CONSTRAINT "CHK_a1e90c4c0e366e46618a1b24ae"`);
        await queryRunner.query(`ALTER TABLE "checks" DROP CONSTRAINT "CHK_4025eb02f6eca47a5e4961670a"`);
        await queryRunner.query(`ALTER TABLE "watches" ADD CONSTRAINT "CHK_99b8178078594427b81d218af9" CHECK ("failure_reason" IN ('page_gone', 'blocked', 'unreachable', 'element_not_found', 'value_too_long', 'address_not_allowed', 'page_too_large'))`);
        await queryRunner.query(`ALTER TABLE "checks" ADD CONSTRAINT "CHK_65648d4532f2d4df544bcc4f6a" CHECK ("failure_reason" IN ('page_gone', 'blocked', 'unreachable', 'element_not_found', 'value_too_long', 'address_not_allowed', 'page_too_large'))`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "checks" DROP CONSTRAINT "CHK_65648d4532f2d4df544bcc4f6a"`);
        await queryRunner.query(`ALTER TABLE "watches" DROP CONSTRAINT "CHK_99b8178078594427b81d218af9"`);
        // Added by hand: the older constraints refuse the new reason, so it becomes the nearest one.
        await queryRunner.query(`UPDATE "checks" SET "failure_reason" = 'unreachable' WHERE "failure_reason" = 'page_too_large'`);
        await queryRunner.query(`UPDATE "watches" SET "failure_reason" = 'unreachable' WHERE "failure_reason" = 'page_too_large'`);
        await queryRunner.query(`ALTER TABLE "checks" ADD CONSTRAINT "CHK_4025eb02f6eca47a5e4961670a" CHECK ((failure_reason = ANY (ARRAY['page_gone'::text, 'blocked'::text, 'unreachable'::text, 'element_not_found'::text, 'value_too_long'::text, 'address_not_allowed'::text])))`);
        await queryRunner.query(`ALTER TABLE "watches" ADD CONSTRAINT "CHK_a1e90c4c0e366e46618a1b24ae" CHECK ((failure_reason = ANY (ARRAY['page_gone'::text, 'blocked'::text, 'unreachable'::text, 'element_not_found'::text, 'value_too_long'::text, 'address_not_allowed'::text])))`);
    }

}
