import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Đồng bộ nhất quán trạng thái giữa `book_copies.status`, `book_copies.is_available`
 * và `books.is_available` cho các bản ghi hiện có trong cơ sở dữ liệu.
 */
export class SyncBookCopyAndBookAvailability1771000000000 implements MigrationInterface {
  name = 'SyncBookCopyAndBookAvailability1771000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1. Bản sao đang có phiếu mượn chưa trả phải ở trạng thái borrowed + is_available = false
    await queryRunner.query(`
      UPDATE book_copies c
         SET status = 'borrowed',
             is_available = false,
             updated_at = CURRENT_TIMESTAMP
       WHERE EXISTS (
         SELECT 1
           FROM borrow_records r
          WHERE r.book_copy_id = c.id
            AND r.return_at IS NULL
            AND r.status IN ('borrowed', 'overdue')
       )
         AND (c.status <> 'borrowed' OR c.is_available <> false)
    `);

    // 2. Bản sao đang available (và không có phiếu mượn active) phải có is_available = true
    await queryRunner.query(`
      UPDATE book_copies c
         SET is_available = true,
             updated_at = CURRENT_TIMESTAMP
       WHERE c.status = 'available'
         AND c.is_available = false
         AND NOT EXISTS (
           SELECT 1
             FROM borrow_records r
            WHERE r.book_copy_id = c.id
              AND r.return_at IS NULL
              AND r.status IN ('borrowed', 'overdue')
         )
    `);

    // 3. Bản sao ở trạng thái không lưu thông (borrowed/maintenance/disposed) phải có is_available = false
    await queryRunner.query(`
      UPDATE book_copies
         SET is_available = false,
             updated_at = CURRENT_TIMESTAMP
       WHERE status IN ('borrowed', 'maintenance', 'disposed')
         AND is_available = true
    `);

    // 4. Đồng bộ lại cờ books.is_available theo số bản sao thực sự mượn được
    await queryRunner.query(`
      UPDATE books b
         SET is_available = EXISTS (
           SELECT 1
             FROM book_copies c
            WHERE c.book_id = b.id
              AND c.status = 'available'
              AND c.is_available = true
              AND c.condition IN ('new', 'good')
         )
    `);
  }

  public async down(_queryRunner: QueryRunner): Promise<void> {
    // Data reconciliation migration is idempotent and non-destructive; no down rollback required.
  }
}
