import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Xóa các dòng cấu hình trùng lặp (category, config_key) trong system_configs
 * (giữ lại dòng có updated_at mới nhất) và thêm unique index để ngăn chèn trùng.
 */
export class DedupeSystemConfigs1771100000000 implements MigrationInterface {
  name = 'DedupeSystemConfigs1771100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM system_configs
      WHERE id IN (
        SELECT id FROM (
          SELECT
            id,
            ROW_NUMBER() OVER (
              PARTITION BY category, config_key
              ORDER BY updated_at DESC, id DESC
            ) AS rn
          FROM system_configs
        ) ranked
        WHERE rn > 1
      )
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UX_system_configs_category_key"
      ON system_configs (category, config_key)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "UX_system_configs_category_key"`);
  }
}
