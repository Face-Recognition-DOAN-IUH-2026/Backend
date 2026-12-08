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
}
