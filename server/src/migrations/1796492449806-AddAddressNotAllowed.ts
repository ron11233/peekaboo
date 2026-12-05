import { MigrationInterface, QueryRunner } from "typeorm";

export class AddAddressNotAllowed1796492449806 implements MigrationInterface {
    name = 'AddAddressNotAllowed1796492449806'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watches" DROP CONSTRAINT "CHK_249076e7794974518d60541ab1"`);
        await queryRunner.query(`ALTER TABLE "checks" DROP CONSTRAINT "CHK_af8e22b9ba9960ce9ee6a2e219"`);
        await queryRunner.query(`ALTER TABLE "watches" ADD CONSTRAINT "CHK_a1e90c4c0e366e46618a1b24ae" CHECK ("failure_reason" IN ('page_gone', 'blocked', 'unreachable', 'element_not_found', 'value_too_long', 'address_not_allowed'))`);
        await queryRunner.query(`ALTER TABLE "checks" ADD CONSTRAINT "CHK_4025eb02f6eca47a5e4961670a" CHECK ("failure_reason" IN ('page_gone', 'blocked', 'unreachable', 'element_not_found', 'value_too_long', 'address_not_allowed'))`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "checks" DROP CONSTRAINT "CHK_4025eb02f6eca47a5e4961670a"`);
        await queryRunner.query(`ALTER TABLE "watches" DROP CONSTRAINT "CHK_a1e90c4c0e366e46618a1b24ae"`);
        // Added by hand: the older constraints refuse the new reason, so it becomes the nearest one.
        await queryRunner.query(`UPDATE "checks" SET "failure_reason" = 'unreachable' WHERE "failure_reason" = 'address_not_allowed'`);
        await queryRunner.query(`UPDATE "watches" SET "failure_reason" = 'unreachable' WHERE "failure_reason" = 'address_not_allowed'`);
        await queryRunner.query(`ALTER TABLE "checks" ADD CONSTRAINT "CHK_af8e22b9ba9960ce9ee6a2e219" CHECK ((failure_reason = ANY (ARRAY['page_gone'::text, 'blocked'::text, 'unreachable'::text, 'element_not_found'::text, 'value_too_long'::text])))`);
        await queryRunner.query(`ALTER TABLE "watches" ADD CONSTRAINT "CHK_249076e7794974518d60541ab1" CHECK ((failure_reason = ANY (ARRAY['page_gone'::text, 'blocked'::text, 'unreachable'::text, 'element_not_found'::text, 'value_too_long'::text])))`);
    }

}
