import { MigrationInterface, QueryRunner } from 'typeorm';

export class ZzTestProbe9999999999999 implements MigrationInterface {
  name = 'ZzTestProbe9999999999999';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('CREATE TABLE test_probe (id int)');
    throw new Error('deliberate migration failure');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS test_probe');
  }
}
