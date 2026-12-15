import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddTrustScoreConfigs1771000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const rows: Array<[string, string, string, string, string]> = [
      ['borrow', 'trust_score_enabled', 'true', 'Bật giới hạn theo Điểm Uy Tín', 'Tự động áp dụng hạn mức mượn và nhắc hạn sớm theo điểm uy tín của độc giả'],
      ['borrow', 'trust_good_threshold', '70', 'Ngưỡng Uy tín Tốt (Xanh)', 'Điểm tối thiểu (0-100) để được hưởng đầy đủ hạn mức mượn chuẩn'],
      ['borrow', 'trust_warning_threshold', '40', 'Ngưỡng Cần lưu ý (Vàng)', 'Điểm tối thiểu (0-100) mức Cần lưu ý; dưới ngưỡng này chuyển sang Cảnh báo cao (Đỏ)'],
      ['borrow', 'trust_warning_max_books', '2', 'Hạn mức sách mức Cần lưu ý', 'Số sách tối đa được mượn đồng thời khi điểm ở vùng Vàng'],
      ['borrow', 'trust_restricted_max_books', '1', 'Hạn mức sách mức Cảnh báo cao', 'Số sách tối đa được mượn đồng thời khi điểm ở vùng Đỏ'],
      ['borrow', 'trust_early_reminder_days', '3', 'Số ngày nhắc hạn sớm (Vàng/Đỏ)', 'Số ngày gửi thông báo nhắc hạn trước ngày trả cho độc giả nhóm Vàng/Đỏ'],
    ];

    for (const [category, key, value, label, description] of rows) {
      await queryRunner.query(
        `INSERT INTO system_configs (category, config_key, config_value, label, description)
         SELECT $1::varchar, $2::varchar, $3::jsonb, $4::varchar, $5::text
         WHERE NOT EXISTS (SELECT 1 FROM system_configs WHERE category = $1::varchar AND config_key = $2::varchar)`,
        [category, key, value, label, description],
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DELETE FROM system_configs
      WHERE category = 'borrow'
        AND config_key IN (
          'trust_score_enabled',
          'trust_good_threshold',
          'trust_warning_threshold',
          'trust_warning_max_books',
          'trust_restricted_max_books',
          'trust_early_reminder_days'
        );
    `);
  }
}
