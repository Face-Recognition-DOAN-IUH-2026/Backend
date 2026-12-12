import { EntityManager, In, IsNull, Not } from 'typeorm';
import { HttpError } from '../../../shared/error-handler';
import { AppDataSource } from '../data-source';
import { Book } from '../entities/Book';
import { BookCopy } from '../entities/BookCopy';
import { BookCopyConditionHistory } from '../entities/BookCopyConditionHistory';
import { BorrowRecord } from '../entities/BorrowRecord';
import { BorrowSlip } from '../entities/BorrowSlip';
import { config } from '../config';
import { finalizeReturnFees } from '../services/returnFinalizer';
import { PaymentFinalization } from '../utils/fineCalculator';
import { WaitlistRepository } from './WaitlistRepository';
import { configService } from '../services/ConfigService';
import { CopyCondition, DEFAULT_CONDITION, DEFAULT_COPY_STATUS, markCopyAsBorrowed } from '../constants/copy';
import { BookRepository } from './BookRepository';
import { BookCopyRepository } from './BookCopyRepository';
import { BorrowRecordRepository } from './BorrowRecordRepository';
import { BorrowSlipRepository } from './BorrowSlipRepository';
import { BorrowStatsRepository } from './BorrowStatsRepository';

/**
 * BorrowRepository — facade over the split borrow domain repositories.
 *
 * Kept as a single entry point so existing routes/services/tests that do
 * `new BorrowRepository()` or `jest.mock('../../repositories/BorrowRepository')`
 * keep working unchanged. Every public method keeps its original name and
 * signature; most delegate to the owning sub-repository, while cross-entity
 * operations (returns, slips, disposal, stats) stay here.
 *
 * Sub-repositories receive their repositories explicitly via constructor.
 */
export class BorrowRepository {
  public books = AppDataSource.getRepository(Book);
  public copies = AppDataSource.getRepository(BookCopy);
  public records = AppDataSource.getRepository(BorrowRecord);
  public slips = AppDataSource.getRepository(BorrowSlip);
  public conditionHistory = AppDataSource.getRepository(BookCopyConditionHistory);

  private bookRepo = new BookRepository(this.books, this.copies);
  private copyRepo = new BookCopyRepository(this.copies, this.books);
  private recordRepo = new BorrowRecordRepository(this.records);
  private slipRepo = new BorrowSlipRepository(this.slips, this.records);
  private statsRepo = new BorrowStatsRepository(this.books, this.copies, this.records);

  // ==== Book delegation ====

  /** Tìm đầu sách theo mã ISBN (bỏ qua dấu gạch ngang và khoảng trắng), kèm danh sách bản sao. */
  getBookByIsbn(isbn: string) {
    return this.bookRepo.getBookByIsbn(isbn);
  }

  /** Tìm đầu sách theo mã ISBN đã chuẩn hóa sẵn, kèm danh sách bản sao. */
  getBookByNormalizedIsbn(isbn: string) {
    return this.bookRepo.getBookByNormalizedIsbn(isbn);
  }

  /** Tìm đầu sách theo mã định danh, kèm danh sách bản sao. */
  getBookById(id: string) {
    return this.bookRepo.getBookById(id);
  }

  /** Lấy danh sách đầu sách có phân trang và tìm kiếm theo ISBN, tên sách hoặc tác giả, kèm thống kê số bản sao. */
  async listBooks(skip = 0, limit = 20, search?: string) {
    return this.bookRepo.listBooks(skip, limit, search);
  }

  /** Tạo mới một đầu sách với mã ISBN đã chuẩn hóa và các thông tin biên mục bổ sung. */
  async createBook(
    isbn: string,
    title: string,
    author?: string | null,
    coverUrl?: string | null,
    shelfLocation?: string | null,
    extra?: {
      subtitle?: string | null;
      publisher?: string | null;
      publishedDate?: string | null;
      description?: string | null;
      pageCount?: number | null;
      categories?: string | null;
      averageRating?: number | null;
      language?: string | null;
      isbn10?: string | null;
      isbn13?: string | null;
      price?: number | null;
    },
  ) {
    return this.bookRepo.createBook(isbn, title, author, coverUrl, shelfLocation, extra);
  }

  /** Tạo mới hoặc cập nhật thông tin đầu sách dựa trên mã ISBN, trả về bản ghi sách và cờ cho biết có tạo mới hay không. */
  async upsertBook(
    isbn: string,
    title: string,
    author?: string | null,
    coverUrl?: string | null,
    extra?: {
      subtitle?: string | null;
      publisher?: string | null;
      publishedDate?: string | null;
      description?: string | null;
      pageCount?: number | null;
      categories?: string | null;
      averageRating?: number | null;
      language?: string | null;
      isbn10?: string | null;
      isbn13?: string | null;
      price?: number | null;
    },
  ) {
    return this.bookRepo.upsertBook(isbn, title, author, coverUrl, extra);
  }

  /** Cập nhật thông tin biên mục, vị trí kệ hoặc giá bìa của một đầu sách theo mã định danh. */
  async updateBook(bookId: string, fields: Partial<Pick<Book, 'title' | 'subtitle' | 'author' | 'coverUrl' | 'publisher' | 'publishedDate' | 'description' | 'pageCount' | 'categories' | 'averageRating' | 'language' | 'shelfLocation' | 'price'>>): Promise<Book | null> {
    return this.bookRepo.updateBook(bookId, fields);
  }

  /** Tìm hàng loạt đầu sách theo danh sách mã ISBN và trả về Map ánh xạ từ ISBN sang bản ghi sách. */
  async getBooksByIsbns(isbns: string[]) {
    return this.bookRepo.getBooksByIsbns(isbns);
  }

  /** Trả về Map<bookId, reason> cho các đầu sách đang có bản sao được mượn hoặc phiếu mượn chưa trả. */
  private async getBooksWithActiveBorrows(bookIds: string[]): Promise<Map<string, string>> {
    const blocked = new Map<string, string>();
    if (bookIds.length === 0) return blocked;

    const recordQb = this.records.createQueryBuilder('r');
    if (typeof recordQb?.select === 'function') {
      const activeRows = await recordQb
        .select('r.book_id', 'bookId')
        .where('r.book_id IN (:...bookIds)', { bookIds })
        .andWhere('r.return_at IS NULL')
        .andWhere("r.status IN ('borrowed', 'overdue')")
        .getRawMany<{ bookId: string }>();

      for (const row of activeRows) {
        if (row.bookId) {
          blocked.set(row.bookId, 'Sách đang có bản sao được mượn, không thể xóa đầu sách. Hãy xóa từng bản sao chưa mượn.');
        }
      }
    }

    const copyQb = this.copies.createQueryBuilder('c');
    if (typeof copyQb?.select === 'function') {
      const borrowedCopies = await copyQb
        .select('c.book_id', 'bookId')
        .where('c.book_id IN (:...bookIds)', { bookIds })
        .andWhere("c.status = 'borrowed'")
        .getRawMany<{ bookId: string }>();

      for (const row of borrowedCopies) {
        if (row.bookId && !blocked.has(row.bookId)) {
          blocked.set(row.bookId, 'Sách đang có bản sao được mượn, không thể xóa đầu sách. Hãy xóa từng bản sao chưa mượn.');
        }
      }
    }

    return blocked;
  }

  /** Xóa một đầu sách cùng toàn bộ bản sao chưa mượn và lịch sử liên quan (chặn nếu đang có bản sao được mượn). */
  async deleteBookAndCopies(bookId: string): Promise<void> {
    const blocked = await this.getBooksWithActiveBorrows([bookId]);
    const reason = blocked.get(bookId);
    if (reason) {
      throw new HttpError(409, reason);
    }
    await this.recordRepo.deleteBookAndCopiesRecords(bookId);
    await this.bookRepo.deleteBookAndCopies(bookId);
  }

  /** Xóa hàng loạt đầu sách cùng toàn bộ bản sao và bản ghi mượn trả liên quan (bỏ qua đầu sách đang có bản sao được mượn). */
  async bulkDeleteBooks(bookIds: string[]): Promise<{ deleted: number; errors: string[] }> {
    if (bookIds.length === 0) return { deleted: 0, errors: [] };
    const blocked = await this.getBooksWithActiveBorrows(bookIds);
    const errors: string[] = [];
    const deletableIds: string[] = [];

    for (const id of bookIds) {
      const reason = blocked.get(id);
      if (reason) {
        errors.push(`Book ${id}: ${reason}`);
      } else {
        deletableIds.push(id);
      }
    }

    if (deletableIds.length === 0) {
      return { deleted: 0, errors };
    }

    await this.recordRepo.bulkDeleteBooksRecords(deletableIds);
    const result = await this.bookRepo.bulkDeleteBooks(deletableIds);
    return {
      deleted: result.deleted,
      errors: [...errors, ...result.errors],
    };
  }

  /** Cập nhật hàng loạt giá bìa cho danh sách đầu sách và trả về số lượng bản ghi đã cập nhật. */
  async bulkUpdateBookPrices(bookIds: string[], price: number) {
    return this.bookRepo.bulkUpdateBookPrices(bookIds, price);
  }

  /** Thống kê tổng số bản sao, số bản đang sẵn sàng, số bản đang được mượn và số đầu sách đã hết bản sao khả dụng. */
  async getAggregateStats() {
    return this.statsRepo.getAggregateStats();
  }

  /** Thống kê phân bố số lượng bản sao sách theo từng mức tình trạng và trạng thái lưu thông. */
  async getConditionDistribution() {
    return this.statsRepo.getConditionDistribution();
  }

  /** Lấy thống kê và danh sách các bản sao hư hỏng hoặc bị mất cần thủ thư xử lý kèm hành động đề xuất. */
  async getConditionAttention(limit = 200) {
    return this.statsRepo.getConditionAttention(limit);
  }

  /** Thống kê tổng quan kho sách gồm số đầu sách, bản sao theo trạng thái/tình trạng, thể loại, độ phủ giá và lượt nhập 30 ngày qua. */
  async getInventoryStats() {
    return this.statsRepo.getInventoryStats();
  }

  // ==== Copy delegation ====

  /** Tìm bản sao sách theo mã barcode (bỏ qua dấu gạch ngang, khoảng trắng và chữ hoa/thường), kèm thông tin đầu sách. */
  getCopyByBarcode(barcode: string) {
    return this.copyRepo.getCopyByBarcode(barcode);
  }

  /** Tìm bản sao sách theo mã định danh, kèm thông tin đầu sách. */
  getCopyById(id: string) {
    return this.copyRepo.getCopyById(id);
  }

  /** Lấy danh sách bản sao sách theo tập hợp mã định danh và trả về Map ánh xạ từ id sang bản sao kèm đầu sách. */
  async getCopiesByIds(ids: string[]): Promise<Map<string, BookCopy & { book: Book }>> {
    return this.copyRepo.getCopiesByIds(ids);
  }

  /** Tìm một bản sao đang sẵn sàng cho mượn (trạng thái `available`, không bị mất) của đầu sách, ưu tiên bản cũ nhất. */
  async getAvailableCopy(bookId: string) {
    return this.copyRepo.getAvailableCopy(bookId);
  }

  /** Tạo mới một bản sao sách với mã barcode đã chuẩn hóa, vị trí kệ và tình trạng/trạng thái mặc định. */
  async createCopy(
    bookId: string,
    barcode: string,
    shelfLocation?: string | null,
    options?: { condition?: string; status?: string; importedAt?: Date },
  ) {
    return this.copyRepo.createCopy(bookId, barcode, shelfLocation, options);
  }

  /** Liệt kê toàn bộ bản sao của một đầu sách, sắp xếp theo mã barcode tăng dần. */
  listCopiesByBook(bookId: string) {
    return this.copyRepo.listCopiesByBook(bookId);
  }

  /** Cập nhật tình trạng, trạng thái, vị trí kệ hoặc barcode của bản sao và tự động đồng bộ cờ `isAvailable`. */
  async updateCopy(id: string, fields: { condition?: string; status?: string; shelfLocation?: string | null; barcode?: string }) {
    return this.copyRepo.updateCopy(id, fields);
  }

  /** Nhập hàng loạt bản sao cho một đầu sách, tự động bỏ qua các mã barcode đã tồn tại trong hệ thống. */
  async createCopiesBatchWithSkip(bookId: string, barcodes: string[], shelfLocation?: string | null) {
    return this.copyRepo.createCopiesBatchWithSkip(bookId, barcodes, shelfLocation);
  }

  /** Cập nhật trạng thái sẵn sàng cho bản sao và đồng bộ lại cờ `isAvailable` của đầu sách tương ứng. */
  async setCopyAvailable(copy: BookCopy, isAvailable: boolean) {
    return this.copyRepo.setCopyAvailable(copy, isAvailable);
  }

  /** Đếm tổng số bản sao (hoặc chỉ các bản sao đang sẵn sàng) của một đầu sách. */
  async countCopies(bookId: string, availableOnly = false) {
    return this.copyRepo.countCopies(bookId, availableOnly);
  }

  /** Lấy danh sách mã barcode của toàn bộ bản sao thuộc một đầu sách theo thứ tự tăng dần. */
  async getCopyBarcodesByBookId(bookId: string): Promise<string[]> {
    return this.copyRepo.getCopyBarcodesByBookId(bookId);
  }

  /** Lấy số thứ tự lớn nhất từ các mã barcode có tiền tố `LIB` của một đầu sách để sinh mã tiếp theo. */
  async getMaxBarcodeNumberForBook(book: Book) {
    return this.copyRepo.getMaxBarcodeNumberForBook(book);
  }

  /** Lấy danh sách bản sao đang sẵn sàng của một đầu sách, sắp xếp theo mã barcode giảm dần. */
  async getAvailableCopiesByBarcodeDesc(bookId: string) {
    return this.copyRepo.getAvailableCopiesByBarcodeDesc(bookId);
  }

  /** Xóa danh sách các bản sao sách khỏi cơ sở dữ liệu. */
  deleteCopies(copies: BookCopy[]) {
    return this.copyRepo.deleteCopies(copies);
  }

  /** Tìm hàng loạt bản sao sách theo danh sách barcode, trả về Map ánh xạ từ barcode sang bản sao kèm đầu sách. */
  async getCopiesByBarcodes(barcodes: string[]): Promise<Map<string, BookCopy & { book: Book }>> {
    return this.copyRepo.getCopiesByBarcodes(barcodes);
  }

  /** Thống kê tổng số bản sao và số bản sao đang sẵn sàng cho từng đầu sách trong danh sách. */
  async getCopyCountsByBookIds(bookIds: string[]): Promise<Map<string, { total: number; available: number }>> {
    return this.copyRepo.getCopyCountsByBookIds(bookIds);
  }

  // ==== BorrowRecord delegation ====

  /** Tìm một bản ghi đang mượn chưa trả của bạn đọc đối với đầu sách chỉ định, kèm thông tin sách và bản sao. */
  async getActiveBorrow(patronId: string, bookId: string) {
    return this.recordRepo.getActiveBorrow(patronId, bookId);
  }

  /** Lấy tất cả bản ghi đang mượn chưa trả của một bạn đọc đối với một đầu sách, sắp xếp mới nhất trước. */
  async getActiveBorrowsByPatronAndBook(patronId: string, bookId: string) {
    return this.recordRepo.getActiveBorrowsByPatronAndBook(patronId, bookId);
  }

  /** Tìm bản ghi đang mượn chưa trả gắn với một bản sao sách cụ thể. */
  async getActiveBorrowByCopy(copyId: string) {
    return this.recordRepo.getActiveBorrowByCopy(copyId);
  }

  /** Tìm bản ghi mượn trả theo mã định danh, kèm thông tin sách và bản sao. */
  getBorrowRecordById(id: string) {
    return this.recordRepo.getBorrowRecordById(id);
  }

  /** Tìm toàn bộ bản ghi có tiền phạt quá hạn hoặc phí hư hỏng chưa thanh toán, sắp xếp theo ngày trả mới nhất. */
  async findUnpaidFines(): Promise<BorrowRecord[]> {
    return this.recordRepo.findUnpaidFines();
  }

  /** Tìm các bản ghi có tiền phạt hoặc phí hư hỏng chưa thanh toán của một bạn đọc cụ thể. */
  async findUnpaidFinesByPatron(patronId: string): Promise<BorrowRecord[]> {
    return this.recordRepo.findUnpaidFinesByPatron(patronId);
  }

  /** Lấy danh sách bản ghi mượn trả theo tập hợp mã định danh để xử lý thanh toán tiền phạt. */
  async findFineRecordsByIds(ids: string[]): Promise<BorrowRecord[]> {
    return this.recordRepo.findFineRecordsByIds(ids);
  }

  /** Lưu hàng loạt các bản ghi mượn trả vào cơ sở dữ liệu. */
  async saveBorrowRecords(records: BorrowRecord[]): Promise<BorrowRecord[]> {
    return this.recordRepo.saveBorrowRecords(records);
  }

  /** Kiểm tra xem bạn đọc có còn khoản tiền phạt hoặc phí hư hỏng nào chưa thanh toán hay không. */
  async hasUnpaidFinesForPatron(patronId: string): Promise<boolean> {
    return this.recordRepo.hasUnpaidFinesForPatron(patronId);
  }

  /** Lấy toàn bộ bản ghi đang mượn chưa trả trên hệ thống, sắp xếp theo hạn trả tăng dần để phục vụ tác vụ nhắc hạn. */
  getAllActiveBorrows() {
    return this.recordRepo.getAllActiveBorrows();
  }

  /** Đếm số lượng sách đang mượn chưa trả của một bạn đọc. */
  countActiveBorrows(patronId: string) {
    return this.recordRepo.countActiveBorrows(patronId);
  }

  /** Lấy danh sách các bản ghi đang mượn đã quá hạn trả của một bạn đọc. */
  getOverdueBorrows(patronId: string) {
    return this.recordRepo.getOverdueBorrows(patronId);
  }

  /** Thống kê tổng số lượt mượn, số lượt đang mượn và số lượt đang quá hạn trên toàn hệ thống. */
  async getStats(): Promise<{ total: number; active: number; overdue: number }> {
    return this.recordRepo.getStats();
  }

  /** Thống kê tài chính tiền phạt gồm tổng đã thu theo phương thức (tiền mặt/QR), tổng chưa thu và chuỗi số liệu theo tháng. */
  async getFinanceStats(months = 6): Promise<{
    collected_total: number;
    by_method: { cash: number; qr: number; qr_code: number };
    outstanding_total: number;
    paid_count: number;
    unpaid_count: number;
    monthly: Array<{ month: string; collected: number; outstanding_snapshot: number }>;
  }> {
    return this.recordRepo.getFinanceStats(months);
  }

  /** Lấy lịch sử mượn trả của một bạn đọc (tùy chọn lọc theo trạng thái), giới hạn số lượng trả về. */
  getBorrowsByPatron(patronId: string, status?: string, limit = 200) {
    return this.recordRepo.getBorrowsByPatron(patronId, status, limit);
  }

  /** Lấy danh sách tối đa 50 bản ghi đang mượn của một bạn đọc, ưu tiên sắp xếp theo hạn trả gần nhất. */
  getActiveBorrowsByPatron(patronId: string) {
    return this.recordRepo.getActiveBorrowsByPatron(patronId);
  }

  /** Tìm toàn bộ lịch sử bản ghi mượn trả gắn với một bản sao sách. */
  async findRecordsByCopyId(copyId: string): Promise<BorrowRecord[]> {
    return this.recordRepo.findRecordsByCopyId(copyId);
  }

  /** Kiểm tra xem đầu sách có bất kỳ bản sao nào đang được mượn hay không. */
  async hasActiveBorrows(bookId: string): Promise<boolean> {
    return this.recordRepo.hasActiveBorrows(bookId);
  }

  /** Kiểm tra xem một bản sao sách cụ thể có đang trong trạng thái được mượn hay không. */
  async hasActiveBorrowsForCopy(copyId: string): Promise<boolean> {
    return this.recordRepo.hasActiveBorrowsForCopy(copyId);
  }

  /** Lấy danh sách bản ghi mượn trả thuộc một phiếu mượn kèm thông tin sách và bản sao. */
  getRecordsBySlipId(slipId: string) {
    return this.recordRepo.getRecordsBySlipId(slipId);
  }

  // ==== Cross-entity: returns, copies disposal ====

  /** Ghi nhận một dòng lịch sử thay đổi tình trạng của bản sao sách kèm người thực hiện và ghi chú. */
  async insertConditionHistory(copyId: string, condition: string, changedBy?: string | null, note?: string | null) {
    const existing = await this.copies.findOne({ where: { id: copyId } });
    const row = this.conditionHistory.create({
      copyId,
      previousCondition: existing?.condition ?? null,
      condition,
      changedBy: changedBy || null,
      note: note || null,
    });
    return this.conditionHistory.save(row);
  }

  /** Lấy số thứ tự barcode `LIB` lớn nhất hiện có của từng đầu sách theo danh sách ISBN để cấp mã tiếp theo. */
  async getBarcodeOffsetsByBooks(isbns: string[]) {
    if (!isbns.length) return new Map<string, number>();
    const rows = await this.copies.createQueryBuilder('copy')
      .innerJoin(Book, 'book', 'book.id = copy.bookId')
      .select('book.isbn', 'isbn')
      .addSelect('MAX(copy.barcode)', 'max_barcode')
      .where('book.isbn IN (:...isbns)', { isbns })
      .andWhere('copy.barcode LIKE :prefix', { prefix: 'LIB%' })
      .groupBy('book.isbn')
      .getRawMany();
    const map = new Map<string, number>();
    rows.forEach((row) => {
      const barcode = String(row.max_barcode || '');
      const normalized = barcode.replace(/[\s-]+/g, '');
      const match = normalized.match(/(\d{3})$/);
      if (match) map.set(row.isbn, Number(match[1]));
    });
    return map;
  }

  /** Thống kê tổng số bản sao và số bản đang sẵn sàng cho danh sách đầu sách. */
  async getStatsForBooks(bookIds: string[]) {
    return this.bookRepo.getStatsForBooks(bookIds);
  }

  /**
   * Single write-back point for a returned copy: condition, status,
   * is_available (plus the book-level rollup) and the condition audit row.
   */
  async applyReturnToCopy(
    copy: BookCopy,
    condition: string,
    record?: BorrowRecord | null,
    changedBy?: string | null,
    manager?: EntityManager,
  ) {
    const copyRepo = manager ? manager.getRepository(BookCopy) : this.copies;
    const bookRepo = manager ? manager.getRepository(Book) : this.books;
    const historyRepo = manager ? manager.getRepository(BookCopyConditionHistory) : this.conditionHistory;

    const previousCondition = copy.condition ?? null;
    copy.condition = condition;
    copy.status = condition === 'lost' ? 'disposed' : 'available';
    copy.isAvailable = copy.status === 'available';
    copy.updatedAt = new Date();
    await copyRepo.save(copy);

    const availableCount = await copyRepo.count({ where: { bookId: copy.bookId, isAvailable: true } });
    const book = await bookRepo.findOne({ where: { id: copy.bookId } });
    if (book) {
      book.isAvailable = availableCount > 0;
      await bookRepo.save(book);
    }

    await historyRepo.save(
      historyRepo.create({
        copyId: copy.id,
        previousCondition,
        condition,
        changedBy: changedBy || null,
        note: record ? `Trả sách (phiếu ${record.id})` : 'Trả sách',
      }),
    );

    return copy;
  }

  /** Thanh lý và xóa một bản sao khỏi kho sau khi kiểm tra không đang được mượn, đồng thời tách liên kết ở các bản ghi lịch sử. */
  async disposeCopy(copyId: string): Promise<{ detached: number }> {
    const copy = await this.copies.findOne({ where: { id: copyId } });
    if (!copy) throw new HttpError(404, 'Bản sao không tồn tại');
    if (copy.status === 'borrowed' || (await this.hasActiveBorrowsForCopy(copyId))) {
      throw new HttpError(409, 'Bản sao đang được mượn nên không thể xóa');
    }
    const history = await this.findRecordsByCopyId(copyId);
    for (const record of history) {
      record.copyId = null;
    }
    if (history.length > 0) await this.records.save(history);
    await this.copies.remove(copy);

    if (copy.bookId && typeof this.copies?.count === 'function' && typeof this.books?.findOne === 'function') {
      const availableCount = await this.copies.count({
        where: { bookId: copy.bookId, status: 'available' },
      });
      const book = await this.books.findOne({ where: { id: copy.bookId } });
      if (book && book.isAvailable !== (availableCount > 0)) {
        book.isAvailable = availableCount > 0;
        await this.books.save(book);
      }
    }

    return { detached: history.length };
  }

  /** Thanh lý hàng loạt bản sao theo danh sách mã định danh, trả về danh sách đã xóa và các mục bị bỏ qua kèm lý do. */
  async disposeCopies(copyIds: string[]): Promise<{ deleted: string[]; skipped: Array<{ copy_id: string; reason: string }> }> {
    const deleted: string[] = [];
    const skipped: Array<{ copy_id: string; reason: string }> = [];
    for (const copyId of [...new Set(copyIds)]) {
      try {
        await this.disposeCopy(copyId);
        deleted.push(copyId);
      } catch (err: any) {
        skipped.push({ copy_id: copyId, reason: err instanceof HttpError ? err.message : 'Lỗi không xác định' });
      }
    }
    return { deleted, skipped };
  }

  // ==== BorrowSlip delegation ====

  /** Tìm phiếu mượn đang ở trạng thái hoạt động (`active`) theo mã phiếu. */
  getActiveSlip(slipId: string) {
    return this.slipRepo.getActiveSlip(slipId);
  }

  /** Kiểm tra nếu phiếu mượn không còn bản ghi nào đang mượn thì đóng phiếu (`closed`) và trả về `true`. */
  async closeSlipIfComplete(slipId: string) {
    return this.slipRepo.closeSlipIfComplete(slipId);
  }

  /** Lấy danh sách phiếu mượn của một bạn đọc theo thứ tự tạo mới nhất, giới hạn số lượng trả về. */
  getSlipsByPatron(patronId: string, limit = 100) {
    return this.slipRepo.getSlipsByPatron(patronId, limit);
  }

  /** Lấy thông tin một phiếu mượn theo mã UUID. */
  getSlipById(slipId: string) {
    return this.slipRepo.getSlipById(slipId);
  }

  /** Lấy toàn bộ phiếu mượn kèm thống kê số sách chưa trả / quá hạn. */
  getAllSlipsWithStats() {
    return this.slipRepo.getAllSlipsWithStats();
  }

  // ==== Cross-entity: borrow record / slip creation ====

  /** Tạo bản ghi mượn sách mới với hạn trả theo cấu hình hệ thống và đặt lại trạng thái hàng đợi đã thông báo của đầu sách. */
  async createBorrowRecord(patronId: string, bookId: string, copyId?: string | null, shelfLocation?: string | null) {
    const limits = await configService.getBorrowLimits();
    const dueAt = new Date(Date.now() + limits.maxBorrowDays * 24 * 60 * 60 * 1000);
    const record = this.records.create({ patronId, bookId, copyId: copyId || null, borrowAt: new Date(), dueAt, shelfLocation: shelfLocation || null, status: 'borrowed' });
    const saved = await this.records.save(record);

    // BLF-WL-01 1b: a new borrow for this book re-arms its notified waiters so
    // they are re-notified when the book is returned again. Best-effort — a
    // waitlist reset failure never fails the borrow.
    try {
      await new WaitlistRepository().resetNotifiedToWaiting(bookId);
    } catch {
      // swallow: borrow success is independent of waitlist state
    }

    return saved;
  }

  /** Ghi nhận trả sách, tính toán và chốt các khoản phạt quá hạn/hư hỏng, lưu bản ghi và đóng phiếu mượn nếu đã trả đủ. */
  async returnBook(record: BorrowRecord, returnedByUserId?: string | null, returnedByEmail?: string | null, returnMethod?: string | null, note?: string | null, payment?: PaymentFinalization) {
    record.returnAt = new Date();
    record.status = 'returned';
    record.returnedByUserId = returnedByUserId || null;
    record.returnedByEmail = returnedByEmail || null;
    record.returnMethod = returnMethod || null;
    record.note = note || null;
    record.updatedAt = new Date();

    const fineConfig = await configService.getFineConfig();
    finalizeReturnFees(record, payment ?? {}, fineConfig);

    const saved = await this.records.save(record);
    if (record.slipId) {
      await this.closeSlipIfComplete(record.slipId);
    }
    return saved;
  }

  /** Tạo phiếu mượn và các bản ghi mượn sách trong giao dịch có khóa bi quan (`SELECT FOR UPDATE`) để tránh mượn trùng bản sao. */
  async createSlip(
    patronId: string,
    bookIds: string[],
    copyIds: (string | null)[],
    shelfLocations: (string | null)[],
    createdByUserId?: string | null,
    createdByEmail?: string | null,
    note?: string | null,
  ) {
    const limits = await configService.getBorrowLimits();
    const dueAt = new Date(Date.now() + limits.maxBorrowDays * 24 * 60 * 60 * 1000);

    const qr = AppDataSource.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();

    try {
      // ── Pessimistic lock: SELECT FOR UPDATE on every copy being borrowed ──
      // This prevents two concurrent requests from borrowing the same copy.
      const validCopyIds = copyIds.filter((id): id is string => !!id);
      if (validCopyIds.length > 0) {
        const lockedCopies = await qr.manager
          .getRepository(BookCopy)
          .createQueryBuilder('copy')
          .setLock('pessimistic_write')
          .whereInIds(validCopyIds)
          .getMany();

        for (const copy of lockedCopies) {
          if (!copy.isAvailable) {
            throw new Error(`Bản sao ${copy.barcode} vừa được mượn bởi người khác. Vui lòng thử lại.`);
          }
          markCopyAsBorrowed(copy);
          copy.updatedAt = new Date();
        }
        await qr.manager.getRepository(BookCopy).save(lockedCopies);
      }

      const slip = qr.manager.getRepository(BorrowSlip).create({
        patronId,
        dueAt,
        status: 'active',
        createdByUserId: createdByUserId || null,
        createdByEmail: createdByEmail || null,
        totalItems: bookIds.length,
        note: note || null,
      });
      await qr.manager.getRepository(BorrowSlip).save(slip);

      const records: BorrowRecord[] = [];
      for (let i = 0; i < bookIds.length; i += 1) {
        const record = qr.manager.getRepository(BorrowRecord).create({
          patronId,
          bookId: bookIds[i],
          copyId: copyIds[i] || null,
          slipId: slip.id,
          borrowAt: new Date(),
          dueAt,
          shelfLocation: shelfLocations[i] || null,
          status: 'borrowed',
        });
        records.push(record);
      }
      await qr.manager.getRepository(BorrowRecord).save(records);

      slip.totalItems = records.length;
      await qr.manager.getRepository(BorrowSlip).save(slip);

      await qr.commitTransaction();
      return { slip, records };
    } catch (err) {
      await qr.rollbackTransaction();
      throw err;
    } finally {
      await qr.release();
    }
  }

  /** Tổng hợp số liệu báo cáo lưu thông, biến động kho, top sách mượn nhiều/ít nhất và thống kê mượn quá hạn theo bạn đọc trong kỳ. */
  async getReportStats(fromDate?: Date, toDate?: Date) {
    return this.statsRepo.getReportStats(fromDate, toDate);
  }
}
