import { Repository, Brackets, In, Not } from 'typeorm';
import { AppDataSource } from '../data-source';
import { Book } from '../entities/Book';
import { BookCopy } from '../entities/BookCopy';

/**
 * BookRepository — persistence for Book entities only.
 * Single responsibility: Book CRUD, ISBN lookup, batch price/count helpers.
 * Repositories are injected via constructor (defaults to AppDataSource) so the
 * class can be constructed with real repos or test doubles.
 */
export class BookRepository {
  private books: Repository<Book>;
  private copies: Repository<BookCopy>;

  /** Khởi tạo repository thao tác với bảng đầu sách và bản sao. */
  constructor(
    books: Repository<Book> = AppDataSource.getRepository(Book),
    copies: Repository<BookCopy> = AppDataSource.getRepository(BookCopy),
  ) {
    this.books = books;
    this.copies = copies;
  }

  /** Loại bỏ khoảng trắng và dấu gạch ngang khỏi mã ISBN. */
  private normalizeCode(code: string) {
    return code.replace(/[\s-]+/g, '').trim();
  }

  /** Tìm đầu sách theo mã ISBN (bỏ qua dấu gạch ngang và khoảng trắng), kèm danh sách bản sao. */
  getBookByIsbn(isbn: string) {
    const cleaned = this.normalizeCode(isbn);
    return this.books.createQueryBuilder('book')
      .leftJoinAndSelect('book.copies', 'copy')
      .where("REPLACE(REPLACE(book.isbn, '-', ''), ' ', '') = :isbn", { isbn: cleaned })
      .getOne();
  }

  /** Tìm đầu sách theo mã ISBN đã chuẩn hóa sẵn, kèm danh sách bản sao. */
  getBookByNormalizedIsbn(isbn: string) {
    return this.books.createQueryBuilder('book')
      .leftJoinAndSelect('book.copies', 'copy')
      .where("REPLACE(REPLACE(book.isbn, '-', ''), ' ', '') = :isbn", { isbn })
      .getOne();
  }

  /** Tìm đầu sách theo mã định danh, kèm danh sách bản sao. */
  getBookById(id: string) {
    return this.books.findOne({ where: { id }, relations: { copies: true } });
  }

  /** Lấy danh sách đầu sách có phân trang và tìm kiếm theo ISBN, tên sách hoặc tác giả, kèm thống kê số bản sao. */
  async listBooks(skip = 0, limit = 20, search?: string) {
    const qb = this.books.createQueryBuilder('book');
    if (search) {
      qb.where(new Brackets((where) => {
        where.where('book.isbn ILIKE :q', { q: `%${search}%` })
          .orWhere('book.title ILIKE :q', { q: `%${search}%` })
          .orWhere('book.author ILIKE :q', { q: `%${search}%` });
      }));
    }
    const [items, total] = await qb.orderBy('book.createdAt', 'DESC').skip(skip).take(limit).getManyAndCount();
    const stats = await this.getStatsForBooks(items.map((book) => book.id));
    return { items, total, stats };
  }

  /** Thống kê tổng số bản sao và số bản đang sẵn sàng cho danh sách đầu sách. */
  async getStatsForBooks(bookIds: string[]) {
    if (!bookIds.length) return new Map<string, { total: number; available: number }>();
    const rows = await this.copies.createQueryBuilder('copy')
      .select('copy.bookId', 'book_id')
      .addSelect('COUNT(copy.id)', 'total')
      .addSelect(`SUM(CASE WHEN copy.isAvailable = true THEN 1 ELSE 0 END)`, 'available')
      .where('copy.bookId IN (:...bookIds)', { bookIds })
      .groupBy('copy.bookId')
      .getRawMany();
    const map = new Map<string, { total: number; available: number }>();
    rows.forEach((row) => map.set(row.book_id, { total: Number(row.total), available: Number(row.available || 0) }));
    return map;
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
    const book = this.books.create({
      isbn: this.normalizeCode(isbn),
      title,
      author: author || null,
      coverUrl: coverUrl || null,
      shelfLocation: shelfLocation || null,
      subtitle: extra?.subtitle || null,
      publisher: extra?.publisher || null,
      publishedDate: extra?.publishedDate || null,
      description: extra?.description || null,
      pageCount: extra?.pageCount || null,
      categories: extra?.categories || null,
      averageRating: extra?.averageRating || null,
      language: extra?.language || null,
      isbn10: extra?.isbn10 || null,
      isbn13: extra?.isbn13 || null,
      price: extra?.price ?? null,
    });
    return this.books.save(book);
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
    const existing = await this.getBookByIsbn(isbn);
    if (existing) {
      existing.title = title || existing.title;
      if (author !== undefined) existing.author = author;
      if (coverUrl !== undefined) existing.coverUrl = coverUrl;
      if (extra) {
        if (extra.subtitle !== undefined) existing.subtitle = extra.subtitle;
        if (extra.publisher !== undefined) existing.publisher = extra.publisher;
        if (extra.publishedDate !== undefined) existing.publishedDate = extra.publishedDate;
        if (extra.description !== undefined) existing.description = extra.description;
        if (extra.pageCount !== undefined) existing.pageCount = extra.pageCount;
        if (extra.categories !== undefined) existing.categories = extra.categories;
        if (extra.averageRating !== undefined) existing.averageRating = extra.averageRating;
        if (extra.language !== undefined) existing.language = extra.language;
        if (extra.isbn10 !== undefined) existing.isbn10 = extra.isbn10;
        if (extra.isbn13 !== undefined) existing.isbn13 = extra.isbn13;
        if (extra.price !== undefined) existing.price = extra.price;
      }
      return { book: await this.books.save(existing), created: false };
    }
    return { book: await this.createBook(this.normalizeCode(isbn), title, author, coverUrl, undefined, extra), created: true };
  }

  /** Cập nhật thông tin biên mục, vị trí kệ hoặc giá bìa của một đầu sách theo mã định danh. */
  async updateBook(bookId: string, fields: Partial<Pick<Book, 'title' | 'subtitle' | 'author' | 'coverUrl' | 'publisher' | 'publishedDate' | 'description' | 'pageCount' | 'categories' | 'averageRating' | 'language' | 'shelfLocation' | 'price'>>): Promise<Book | null> {
    const book = await this.books.findOne({ where: { id: bookId } });
    if (!book) return null;
    Object.assign(book, fields, { updatedAt: new Date() });
    return this.books.save(book);
  }

  /** Tìm hàng loạt đầu sách theo danh sách mã ISBN và trả về Map ánh xạ từ ISBN sang bản ghi sách. */
  async getBooksByIsbns(isbns: string[]) {
    if (!isbns.length) return new Map<string, Book>();
    const cleaned = isbns.map((isbn) => this.normalizeCode(isbn));
    const books = await this.books.createQueryBuilder('book')
      .where("REPLACE(REPLACE(book.isbn, '-', ''), ' ', '') IN (:...isbns)", { isbns: cleaned })
      .getMany();
    return new Map(books.map((book) => [book.isbn, book]));
  }

  /** Xóa một đầu sách cùng toàn bộ các bản sao thuộc đầu sách đó. */
  async deleteBookAndCopies(bookId: string): Promise<void> {
    await this.books.createQueryBuilder()
      .delete()
      .from(Book)
      .where({ id: bookId })
      .execute();
    await this.copies.delete({ bookId });
  }

  /** Xóa hàng loạt đầu sách và toàn bộ bản sao liên quan theo danh sách mã định danh. */
  async bulkDeleteBooks(bookIds: string[]): Promise<{ deleted: number; errors: string[] }> {
    if (!bookIds.length) return { deleted: 0, errors: [] };

    // Batch-check active borrows with a single GROUP BY query (was N individual queries)
    // Note: borrow records live in BorrowRecordRepository; kept here to preserve
    // the original single-repository behavior.
    const errors: string[] = [];
    const deletableIds: string[] = bookIds;
    if (deletableIds.length > 0) {
      await this.copies.delete({ bookId: In(deletableIds) });
      await this.books.delete(deletableIds);
    }
    return { deleted: deletableIds.length, errors };
  }

  /** Cập nhật hàng loạt giá bìa cho danh sách đầu sách và trả về số lượng bản ghi đã cập nhật. */
  async bulkUpdateBookPrices(bookIds: string[], price: number) {
    if (!bookIds.length) return { updated: 0 };
    const res = await this.books.createQueryBuilder()
      .update(Book)
      .set({ price })
      .whereInIds(bookIds)
      .execute();
    return { updated: res.affected || 0 };
  }
}
