import { Repository, IsNull } from 'typeorm';
import { AppDataSource } from '../data-source';
import { BorrowSlip } from '../entities/BorrowSlip';
import { BorrowRecord } from '../entities/BorrowRecord';

/**
 * BorrowSlipRepository — persistence for BorrowSlip entities only.
 * Single responsibility: borrow slip CRUD and slip completion check.
 * Repositories are injected via constructor (defaults to AppDataSource).
 */
export class BorrowSlipRepository {
  private slips: Repository<BorrowSlip>;
  private records: Repository<BorrowRecord>;

  /** Khởi tạo repository thao tác với bảng phiếu mượn và bản ghi mượn trả. */
  constructor(
    slips: Repository<BorrowSlip> = AppDataSource.getRepository(BorrowSlip),
    records: Repository<BorrowRecord> = AppDataSource.getRepository(BorrowRecord),
  ) {
    this.slips = slips;
    this.records = records;
  }

  /** Tìm phiếu mượn đang ở trạng thái hoạt động (`active`) theo mã phiếu. */
  getActiveSlip(slipId: string) {
    return this.slips.findOne({ where: { id: slipId, status: 'active' } });
  }

  /** Kiểm tra nếu phiếu mượn không còn bản ghi nào đang mượn thì đóng phiếu (`closed`) và trả về `true`. */
  async closeSlipIfComplete(slipId: string) {
    const remaining = await this.records.count({ where: { slipId, status: 'borrowed', returnAt: IsNull() } });
    if (remaining === 0) {
      await this.slips.update(slipId, { status: 'closed', updatedAt: new Date() });
      return true;
    }
    return false;
  }

  /** Lấy danh sách bản ghi mượn trả thuộc một phiếu mượn kèm thông tin sách và bản sao, sắp xếp mới nhất trước. */
  getRecordsBySlipId(slipId: string) {
    return this.records.find({ where: { slipId }, relations: { book: true, copy: true }, order: { borrowAt: 'DESC' } });
  }

  /** Lấy danh sách phiếu mượn của một bạn đọc theo thứ tự tạo mới nhất, giới hạn số lượng trả về. */
  getSlipsByPatron(patronId: string, limit = 100) {
    return this.slips.find({ where: { patronId }, order: { createdAt: 'DESC' }, take: limit });
  }

  /** Lấy thông tin một phiếu mượn theo mã UUID. */
  getSlipById(slipId: string) {
    return this.slips.findOne({ where: { id: slipId } });
  }

  /** Lấy tất cả phiếu mượn kèm số sách chưa trả / quá hạn để tính trạng thái hiệu lực. */
  async getAllSlipsWithStats() {
    const slips = await this.slips.find({ order: { createdAt: 'DESC' } });
    if (slips.length === 0) return [];

    const rows = await this.records
      .createQueryBuilder('r')
      .select('r.slip_id', 'slipId')
      .addSelect('COUNT(r.id)', 'totalRecords')
      .addSelect("COUNT(r.id) FILTER (WHERE r.return_at IS NULL AND r.status IN ('borrowed', 'overdue'))", 'unreturnedCount')
      .addSelect("COUNT(r.id) FILTER (WHERE r.return_at IS NULL AND r.status IN ('borrowed', 'overdue') AND r.due_at < NOW())", 'overdueCount')
      .where('r.slip_id IS NOT NULL')
      .groupBy('r.slip_id')
      .getRawMany<{ slipId: string; totalRecords: string; unreturnedCount: string; overdueCount: string }>();

    const statsMap = new Map(
      rows.map((row) => [
        row.slipId,
        {
          totalRecords: Number(row.totalRecords) || 0,
          unreturnedCount: Number(row.unreturnedCount) || 0,
          overdueCount: Number(row.overdueCount) || 0,
        },
      ]),
    );

    const now = Date.now();
    return slips.map((slip) => {
      const stat = statsMap.get(slip.id) ?? { totalRecords: 0, unreturnedCount: 0, overdueCount: 0 };
      let effectiveStatus: 'active' | 'returned' | 'overdue' = 'active';
      if (slip.status === 'closed' || (stat.totalRecords > 0 && stat.unreturnedCount === 0)) {
        effectiveStatus = 'returned';
      } else if (stat.overdueCount > 0 || (slip.dueAt && new Date(slip.dueAt).getTime() < now)) {
        effectiveStatus = 'overdue';
      }
      return {
        slip,
        total_items: stat.totalRecords || slip.totalItems,
        unreturned_count: stat.unreturnedCount,
        overdue_count: stat.overdueCount,
        effective_status: effectiveStatus,
      };
    });
  }
}
