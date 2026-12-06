import { MigrationInterface, QueryRunner } from "typeorm";

export class AddWebsite1796553035501 implements MigrationInterface {
    name = 'AddWebsite1796553035501'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watches" ADD "website" text`);
        // Added by hand: the website of existing Watches, with the same rule as Create Watch. An address
        // that does not parse is left without one.
        const rows: { id: string; page_address: string }[] = await queryRunner.query(`SELECT id, page_address FROM "watches"`);
        const ids: string[] = [];
        const websites: string[] = [];
        for (const { id, page_address } of rows) {
            if (!URL.canParse(page_address)) continue;
            ids.push(id);
            websites.push(new URL(page_address).hostname);
        }
        await queryRunner.query(
            `UPDATE "watches" w SET "website" = v.website FROM unnest($1::uuid[], $2::text[]) AS v(id, website) WHERE w.id = v.id`,
            [ids, websites],
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "watches" DROP COLUMN "website"`);
    }

}
