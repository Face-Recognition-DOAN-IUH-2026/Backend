import { Repository, In } from 'typeorm';
import { AppDataSource } from '../data-source';
import { BookCopy } from '../entities/BookCopy';
import { Book } from '../entities/Book';
import { DEFAULT_CONDITION, DEFAULT_COPY_STATUS } from '../constants/copy';

/**
 * BookCopyRepository — persistence for BookCopy entities only.
 * Single responsibility: copy CRUD, availability, barcode scanning, batch
 * import, and book-level availability rollup.
 * Repositories are injected via constructor (defaults to AppDataSource).
 * Methods that also touch BorrowRecord (disposal) live in BorrowRepository.
 */
export class BookCopyRepository {
  private copies: Repository<BookCopy>;
  private books: Repository<Book>;

  /** Khởi tạo repository thao tác với bảng bản sao sách và đầu sách. */
  constructor(
    copies: Repository<BookCopy> = AppDataSource.getRepository(BookCopy),
    books: Repository<Book> = AppDataSource.getRepository(Book),
  ) {
    this.copies = copies;
    this.books = books;
  }

  /** Loại bỏ khoảng trắng và dấu gạch ngang khỏi mã barcode/ISBN. */
  private normalizeCode(code: string) {
    return code.replace(/[\s-]+/g, '').trim();
  }

  /** Tìm bản sao sách theo mã barcode (bỏ qua dấu gạch ngang, khoảng trắng và chữ hoa/thường), kèm thông tin đầu sách. */
  getCopyByBarcode(barcode: string) {
    const cleaned = this.normalizeCode(barcode).toLowerCase();
    return this.copies.createQueryBuilder('copy')
      .leftJoinAndSelect('copy.book', 'book')
      .where("LOWER(REPLACE(REPLACE(copy.barcode, '-', ''), ' ', '')) = :barcode", { barcode: cleaned })
      .getOne();
  }

  /** Tìm bản sao sách theo mã định danh, kèm thông tin đầu sách. */
  getCopyById(id: string) {
    return this.copies.findOne({ where: { id }, relations: { book: true } });
  }

  /** Lấy danh sách bản sao sách theo tập hợp mã định danh và trả về Map ánh xạ từ id sang bản sao kèm đầu sách. */
  async getCopiesByIds(ids: string[]): Promise<Map<string, BookCopy & { book: Book }>> {
    if (!ids.length) return new Map();
    const copies = await this.copies.find({ where: { id: In(ids) }, relations: { book: true } });
    return new Map(copies.map(c => [c.id, c as BookCopy & { book: Book }]));
  }

  /** Tìm một bản sao đang sẵn sàng cho mượn (trạng thái `available`, tình trạng `new`/`good`) của đầu sách, ưu tiên bản cũ nhất. */
  async getAvailableCopy(bookId: string) {
    return this.copies.findOne({
      where: { bookId, isAvailable: true, status: DEFAULT_COPY_STATUS, condition: In(['new', 'good']) },
      order: { createdAt: 'ASC' },
    });
  }

  /** Đồng bộ lại cờ `books.isAvailable` dựa trên số bản sao thực sự có thể mượn (`available` + `new`/`good`). */
  private async syncBookAvailability(bookId: string): Promise<void> {
    const availableCount = await this.copies.count({
      where: {
        bookId,
        isAvailable: true,
        status: DEFAULT_COPY_STATUS,
        condition: In(['new', 'good']),
      },
    });
    const book = await this.books.findOne({ where: { id: bookId } });
    if (book) {
      book.isAvailable = availableCount > 0;
      await this.books.save(book);
    }
  }

  /** Tạo mới một bản sao sách với mã barcode đã chuẩn hóa, vị trí kệ và tình trạng/trạng thái mặc định. */
  async createCopy(
    bookId: string,
    barcode: string,
    shelfLocation?: string | null,
    options?: { condition?: string; status?: string; importedAt?: Date },
  ) {
    const status = options?.status || DEFAULT_COPY_STATUS;
    const copy = this.copies.create({
      bookId,
      barcode: this.normalizeCode(barcode),
      isAvailable: status === 'available',
      shelfLocation: shelfLocation || null,
      condition: options?.condition || DEFAULT_CONDITION,
      status,
      ...(options?.importedAt ? { importedAt: options.importedAt } : {}),
    });
    const saved = await this.copies.save(copy);
    await this.syncBookAvailability(bookId);
    return saved;
  }

  /** Liệt kê toàn bộ bản sao của một đầu sách, sắp xếp theo mã barcode tăng dần. */
  listCopiesByBook(bookId: string) {
    return this.copies.find({ where: { bookId }, order: { barcode: 'ASC' } });
  }

  /** Cập nhật tình trạng, trạng thái, vị trí kệ hoặc barcode của bản sao và tự động đồng bộ cờ `isAvailable`. */
  async updateCopy(id: string, fields: { condition?: string; status?: string; shelfLocation?: string | null; barcode?: string }) {
    const copy = await this.copies.findOne({ where: { id } });
    if (!copy) return null;

    if (fields.condition !== undefined) copy.condition = fields.condition;
    if (fields.barcode !== undefined) copy.barcode = this.normalizeCode(fields.barcode);
    if (fields.shelfLocation !== undefined) copy.shelfLocation = fields.shelfLocation;

    if (fields.status !== undefined) {
      copy.status = fields.status;
    } else if (fields.condition === 'lost') {
      copy.status = 'disposed';
    } else if (fields.condition !== undefined) {
      copy.status = 'available';
    }
    copy.isAvailable = copy.status === 'available';
    copy.updatedAt = new Date();
    const saved = await this.copies.save(copy);
    await this.syncBookAvailability(copy.bookId);
    return saved;
  }

  /** Nhập hàng loạt bản sao cho một đầu sách, tự động bỏ qua các mã barcode đã tồn tại trong hệ thống. */
  async createCopiesBatchWithSkip(bookId: string, barcodes: string[], shelfLocation?: string | null) {
    const normalized = [...new Set(barcodes.map(b => this.normalizeCode(b)))];

    // Batch check which barcodes already exist
    const existingCopies = await this.copies.find({
      where: { barcode: In(normalized) }
    });
    const existingBarcodes = new Set(existingCopies.map(c => c.barcode));

    // Filter out existing barcodes
    const newBarcodes = normalized.filter(b => !existingBarcodes.has(b));
    if (newBarcodes.length === 0) return [];

    // Batch insert new copies
    const now = new Date();
    const newCopies = this.copies.create(
      newBarcodes.map(barcode => ({
        bookId,
        barcode,
        isAvailable: true,
        shelfLocation: shelfLocation || null,
        condition: DEFAULT_CONDITION,
        status: DEFAULT_COPY_STATUS,
        importedAt: now,
      }))
    );
    const saved = await this.copies.save(newCopies);
    await this.syncBookAvailability(bookId);
    return saved;
  }

  /** Cập nhật trạng thái sẵn sàng cho bản sao và đồng bộ lại cờ `isAvailable` của đầu sách tương ứng. */
  async setCopyAvailable(copy: BookCopy, isAvailable: boolean) {
    copy.isAvailable = isAvailable;
    copy.updatedAt = new Date();
    await this.copies.save(copy);
    await this.syncBookAvailability(copy.bookId);
  }

  /** Đếm tổng số bản sao (hoặc chỉ các bản sao đang sẵn sàng) của một đầu sách. */
  async countCopies(bookId: string, availableOnly = false) {
    const where: any = { bookId };
    if (availableOnly) where.isAvailable = true;
    return this.copies.count({ where });
  }

  /** Lấy danh sách mã barcode của toàn bộ bản sao thuộc một đầu sách theo thứ tự tăng dần. */
  async getCopyBarcodesByBookId(bookId: string): Promise<string[]> {
    const copies = await this.copies.find({ where: { bookId }, order: { barcode: 'ASC' } });
    return copies.map((c) => c.barcode);
  }

  /** Lấy số thứ tự lớn nhất từ các mã barcode có tiền tố `LIB` của một đầu sách để sinh mã tiếp theo. */
  async getMaxBarcodeNumberForBook(book: Book) {
    const row = await this.copies.createQueryBuilder('copy')
      .select('MAX(copy.barcode)', 'max_barcode')
      .where('copy.bookId = :bookId', { bookId: book.id })
      .andWhere('copy.barcode LIKE :prefix', { prefix: 'LIB%' })
      .getRawOne();
    const barcode = String(row?.max_barcode || '');
    const normalized = barcode.replace(/[\s-]+/g, '');
    const match = normalized.match(/(\d{3})$/);
    return match ? Number(match[1]) : 0;
  }

  /** Lấy danh sách bản sao đang sẵn sàng của một đầu sách, sắp xếp theo mã barcode giảm dần. */
  async getAvailableCopiesByBarcodeDesc(bookId: string) {
    return this.copies.find({ where: { bookId, isAvailable: true }, order: { barcode: 'DESC' } });
  }

  /** Xóa danh sách các bản sao sách khỏi cơ sở dữ liệu. */
  deleteCopies(copies: BookCopy[]) {
    return this.copies.remove(copies);
  }

  /**
   * Fuzzy search used by Quick Search (barcode / ISBN / title / author).
   *
   * The lookup is split into two UNION branches so PostgreSQL can use the pg_trgm
   * GIN indexes (idx_*_trgm) created by migration 1770800000000. A single
   * `a ILIKE :q OR b.col ILIKE :q` predicate spanning a JOIN cannot use them.
   * Matching ids are then loaded as entities to keep the return type with `book`.
   */
  async quickSearchCopies(query: string, limit = 10): Promise<BookCopy[]> {
    const pattern = `%${query.trim()}%`;
    const matches: Array<{ id: string }> = await this.copies.query(
      `SELECT m.id AS id
         FROM (
           SELECT c.id, c.is_available, b.title
             FROM books b
             JOIN book_copies c ON c.book_id = b.id
            WHERE b.title ILIKE $1 OR b.author ILIKE $1 OR b.isbn ILIKE $1
           UNION
           SELECT c.id, c.is_available, b.title
             FROM book_copies c
             JOIN books b ON b.id = c.book_id
            WHERE c.barcode ILIKE $1
         ) m
        ORDER BY m.is_available DESC, m.title ASC
        LIMIT $2`,
      [pattern, limit],
    );

    if (matches.length === 0) return [];

    const ids = matches.map((match) => match.id);
    const copies = await this.copies.find({
      where: { id: In(ids) },
      relations: { book: true },
    });

    // The UNION already applied availability/title ordering; keep it.
    const byId = new Map(copies.map((copy) => [copy.id, copy]));
    return ids
      .map((id) => byId.get(id))
      .filter((copy): copy is BookCopy => copy !== undefined);
  }

  /** Tìm hàng loạt bản sao sách theo danh sách barcode, trả về Map ánh xạ từ barcode sang bản sao kèm đầu sách. */
  async getCopiesByBarcodes(barcodes: string[]): Promise<Map<string, BookCopy & { book: Book }>> {
    const copies = await this.copies.find({
      where: { barcode: In(barcodes) },
      relations: { book: true },
    });
    return new Map(copies.map(c => [c.barcode, c]));
  }

  /** Thống kê tổng số bản sao và số bản sao đang sẵn sàng cho từng đầu sách trong danh sách. */
  async getCopyCountsByBookIds(bookIds: string[]): Promise<Map<string, { total: number; available: number }>> {
    const result = new Map<string, { total: number; available: number }>();

    const counts = await this.copies
      .createQueryBuilder('copy')
      .select('copy.book_id', 'bookId')
      .addSelect('COUNT(*)', 'total')
      .addSelect('SUM(CASE WHEN copy.is_available = true THEN 1 ELSE 0 END)', 'available')
      .where('copy.book_id IN (:...bookIds)', { bookIds })
      .groupBy('copy.book_id')
      .getRawMany();

    for (const count of counts) {
      result.set(count.bookId, {
        total: parseInt(count.total),
        available: parseInt(count.available),
      });
    }

    return result;
  }
}
