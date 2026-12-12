import { Repository } from 'typeorm';
import { Book } from '../entities/Book';
import { BookCopy } from '../entities/BookCopy';
import { BorrowRecord } from '../entities/BorrowRecord';
import { recommendCopyAction } from '../constants/copy';

/**
 * BorrowStatsRepository — aggregate, condition, inventory, and period report queries.
 * Extracted from BorrowRepository to keep the facade focused on orchestration.
 */
export class BorrowStatsRepository {
  constructor(
    private readonly books: Repository<Book>,
    private readonly copies: Repository<BookCopy>,
    private readonly records: Repository<BorrowRecord>,
  ) {}

  /** Thống kê tổng số bản sao, số bản đang sẵn sàng, số bản đang được mượn và số đầu sách đã hết bản sao khả dụng. */
  async getAggregateStats() {
    const row = await this.copies.createQueryBuilder('copy')
      .select('COUNT(copy.id)', 'total')
      .addSelect(`SUM(CASE WHEN copy.isAvailable = true THEN 1 ELSE 0 END)`, 'available')
      .getRawOne();
    const totalCopies = Number(row?.total || 0);
    const availableCopies = Number(row?.available || 0);
    const outOfStockRow = await this.books.createQueryBuilder('book')
      .select('COUNT(book.id)', 'out_of_stock')
      .where('NOT EXISTS (SELECT 1 FROM book_copies c WHERE c.book_id = book.id AND c.is_available = true)')
      .getRawOne();
    const outOfStockBooks = Number(outOfStockRow?.out_of_stock || 0);
    return { totalCopies, availableCopies, borrowedCopies: totalCopies - availableCopies, outOfStockBooks };
  }

  /** Thống kê phân bố số lượng bản sao sách theo từng mức tình trạng và trạng thái lưu thông. */
  async getConditionDistribution(): Promise<{
    conditions: Record<string, number>;
    statuses: Record<string, number>;
    total_copies: number;
  }> {
    const condRows: Array<{ condition: string | null; count: string }> = await this.copies.createQueryBuilder('copy')
      .select('copy.condition', 'condition')
      .addSelect('COUNT(copy.id)', 'count')
      .groupBy('copy.condition')
      .getRawMany();
    const statusRows: Array<{ status: string | null; count: string }> = await this.copies.createQueryBuilder('copy')
      .select('copy.status', 'status')
      .addSelect('COUNT(copy.id)', 'count')
      .groupBy('copy.status')
      .getRawMany();
    const conditions: Record<string, number> = {};
    const statuses: Record<string, number> = {};
    let total = 0;
    for (const row of condRows) {
      const key = row.condition || 'unknown';
      const count = Number(row.count);
      conditions[key] = (conditions[key] || 0) + count;
      total += count;
    }
    for (const row of statusRows) {
      const key = row.status || 'unknown';
      statuses[key] = (statuses[key] || 0) + Number(row.count);
    }
    return { conditions, statuses, total_copies: total };
  }

  /** Lấy thống kê và danh sách các bản sao hư hỏng hoặc bị mất cần thủ thư xử lý kèm hành động đề xuất. */
  async getConditionAttention(limit = 200): Promise<{
    summary: { minor_damage: number; major_damage: number; lost: number; maintenance: number; disposed: number; total: number };
    items: Array<{ copy: BookCopy; book: Book | null; recommendation: { action: string; label: string; reason: string } }>;
  }> {
    const tracked = ['minor_damage', 'major_damage', 'lost', 'maintenance', 'disposed'];
    const summaryRows: Array<{ condition: string; count: string }> = await this.copies.createQueryBuilder('copy')
      .select('copy.condition', 'condition')
      .addSelect('COUNT(copy.id)', 'count')
      .where('copy.condition IN (:...tracked)', { tracked })
      .groupBy('copy.condition')
      .getRawMany();
    const summary = { minor_damage: 0, major_damage: 0, lost: 0, maintenance: 0, disposed: 0, total: 0 };
    for (const row of summaryRows) {
      if (row.condition in summary) {
        (summary as any)[row.condition] = Number(row.count);
        summary.total += Number(row.count);
      }
    }

    const actionable = await this.copies.createQueryBuilder('copy')
      .leftJoinAndSelect('copy.book', 'book')
      .where('copy.condition IN (:...conds)', { conds: ['minor_damage', 'major_damage', 'lost'] })
      .orderBy(`CASE copy.condition WHEN 'lost' THEN 0 WHEN 'major_damage' THEN 1 ELSE 2 END`)
      .addOrderBy('copy.updatedAt', 'DESC')
      .limit(limit)
      .getMany();

    const items = actionable
      .map((copy) => {
        const recommendation = recommendCopyAction(copy.condition);
        if (!recommendation) return null;
        return { copy, book: (copy as any).book ?? null, recommendation };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    return { summary, items };
  }

  /** Thống kê tổng quan kho sách gồm số đầu sách, bản sao theo trạng thái/tình trạng, thể loại, độ phủ giá và lượt nhập 30 ngày qua. */
  async getInventoryStats(): Promise<{
    books_total: number;
    copies_total: number;
    copies_by_status: Record<string, number>;
    copies_by_condition: Record<string, number>;
    categories: Array<{ name: string; count: number }>;
    price_coverage: { priced: number; unpriced: number };
    imports_last_30d: number;
  }> {
    const [booksTotal, copiesTotal] = await Promise.all([
      this.books.count(),
      this.copies.count(),
    ]);

    const statusRows: Array<{ status: string | null; count: string | number }> = await this.copies
      .createQueryBuilder('copy')
      .select('copy.status', 'status')
      .addSelect('COUNT(copy.id)', 'count')
      .groupBy('copy.status')
      .getRawMany();

    const copiesByStatus: Record<string, number> = {
      available: 0,
      borrowed: 0,
      maintenance: 0,
      disposed: 0,
      reserved: 0,
    };
    for (const row of statusRows) {
      const key = row.status || 'available';
      copiesByStatus[key] = (copiesByStatus[key] || 0) + Number(row.count);
    }

    const condRows: Array<{ condition: string | null; count: string | number }> = await this.copies
      .createQueryBuilder('copy')
      .select('copy.condition', 'condition')
      .addSelect('COUNT(copy.id)', 'count')
      .groupBy('copy.condition')
      .getRawMany();

    const copiesByCondition: Record<string, number> = {
      new: 0,
      good: 0,
      minor_damage: 0,
      major_damage: 0,
      lost: 0,
    };
    for (const row of condRows) {
      const key = row.condition || 'good';
      copiesByCondition[key] = (copiesByCondition[key] || 0) + Number(row.count);
    }

    // Explode categories from books
    const bookCategoryRows: Array<{ categories: string | null }> = await this.books
      .createQueryBuilder('book')
      .select('book.categories', 'categories')
      .getRawMany();

    const categoryMap: Record<string, number> = {};
    for (const row of bookCategoryRows) {
      if (!row.categories || !row.categories.trim()) {
        categoryMap['Chưa phân loại'] = (categoryMap['Chưa phân loại'] || 0) + 1;
        continue;
      }
      const parts = row.categories.split(',').map((c) => c.trim()).filter(Boolean);
      if (parts.length === 0) {
        categoryMap['Chưa phân loại'] = (categoryMap['Chưa phân loại'] || 0) + 1;
      } else {
        for (const p of parts) {
          categoryMap[p] = (categoryMap[p] || 0) + 1;
        }
      }
    }

    const categories = Object.entries(categoryMap)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);

    // Price coverage
    const pricedCount = await this.books
      .createQueryBuilder('book')
      .where('book.price IS NOT NULL AND book.price > 0')
      .getCount();
    const unpricedCount = Math.max(0, booksTotal - pricedCount);

    // Imports in last 30 days
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const importsLast30d = await this.copies
      .createQueryBuilder('copy')
      .where('copy.imported_at >= :thirtyDaysAgo', { thirtyDaysAgo })
      .getCount();

    return {
      books_total: booksTotal,
      copies_total: copiesTotal,
      copies_by_status: copiesByStatus,
      copies_by_condition: copiesByCondition,
      categories,
      price_coverage: { priced: pricedCount, unpriced: unpricedCount },
      imports_last_30d: importsLast30d,
    };
  }

  /** Tổng hợp số liệu báo cáo lưu thông, biến động kho, top sách mượn nhiều/ít nhất và thống kê mượn quá hạn theo bạn đọc trong kỳ. */
  async getReportStats(fromDate?: Date, toDate?: Date): Promise<{
    period: { from: string; to: string };
    circulation: {
      borrows_in_period: number;
      returns_in_period: number;
      active_borrows: number;
      overdue_borrows: number;
      overdue_rate_pct: number;
    };
    inventory_movement: {
      imports_in_period: number;
      damaged_count: number;
      lost_count: number;
      disposed_count: number;
      maintenance_count: number;
    };
    top_borrowed_books: Array<{ book_id: string; title: string; author: string; borrow_count: number }>;
    least_borrowed_books: Array<{ book_id: string; title: string; author: string; borrow_count: number }>;
    patron_borrows: Array<{ patron_id: string; borrow_count: number; overdue_count: number }>;
  }> {
    const end = toDate ?? new Date();
    const start = fromDate ?? new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
    const now = new Date();

    const [
      borrowsInPeriod,
      returnsInPeriod,
      activeBorrows,
      overdueBorrows,
      importsInPeriod,
      damagedCount,
      lostCount,
      disposedCount,
      maintenanceCount,
    ] = await Promise.all([
      this.records
        .createQueryBuilder('r')
        .where('r.borrow_at >= :start AND r.borrow_at <= :end', { start, end })
        .getCount(),
      this.records
        .createQueryBuilder('r')
        .where('r.return_at >= :start AND r.return_at <= :end', { start, end })
        .getCount(),
      this.records
        .createQueryBuilder('r')
        .where('r.status IN (:...statuses)', { statuses: ['borrowed', 'overdue'] })
        .getCount(),
      this.records
        .createQueryBuilder('r')
        .where("r.status = 'overdue' OR (r.status = 'borrowed' AND r.due_at < :now)", { now })
        .getCount(),
      this.copies
        .createQueryBuilder('c')
        .where('c.imported_at >= :start AND c.imported_at <= :end', { start, end })
        .getCount(),
      this.copies
        .createQueryBuilder('c')
        .where('c.condition IN (:...conds)', { conds: ['minor_damage', 'major_damage'] })
        .getCount(),
      this.copies.createQueryBuilder('c').where("c.condition = 'lost'").getCount(),
      this.copies.createQueryBuilder('c').where("c.status = 'disposed'").getCount(),
      this.copies.createQueryBuilder('c').where("c.status = 'maintenance'").getCount(),
    ]);

    const overdueRatePct =
      activeBorrows > 0 ? Math.round((overdueBorrows / activeBorrows) * 1000) / 10 : 0;

    const topRows: Array<{ book_id: string; title: string; author: string; borrow_count: string }> =
      await this.records
        .createQueryBuilder('r')
        .innerJoin('r.book', 'b')
        .select('b.id', 'book_id')
        .addSelect('b.title', 'title')
        .addSelect("COALESCE(b.author, '')", 'author')
        .addSelect('COUNT(r.id)', 'borrow_count')
        .where('r.borrow_at >= :start AND r.borrow_at <= :end', { start, end })
        .groupBy('b.id')
        .addGroupBy('b.title')
        .addGroupBy('b.author')
        .orderBy('borrow_count', 'DESC')
        .limit(5)
        .getRawMany();

    const leastRows: Array<{ book_id: string; title: string; author: string; borrow_count: string }> =
      await this.books
        .createQueryBuilder('b')
        .leftJoin('borrow_records', 'r', 'r.book_id = b.id AND r.borrow_at >= :start AND r.borrow_at <= :end', {
          start,
          end,
        })
        .select('b.id', 'book_id')
        .addSelect('b.title', 'title')
        .addSelect("COALESCE(b.author, '')", 'author')
        .addSelect('COUNT(r.id)', 'borrow_count')
        .groupBy('b.id')
        .addGroupBy('b.title')
        .addGroupBy('b.author')
        .orderBy('borrow_count', 'ASC')
        .addOrderBy('b.title', 'ASC')
        .limit(5)
        .getRawMany();

    const patronRows: Array<{ patron_id: string; borrow_count: string; overdue_count: string }> =
      await this.records
        .createQueryBuilder('r')
        .select('r.patron_id', 'patron_id')
        .addSelect('COUNT(r.id)', 'borrow_count')
        .addSelect(
          "SUM(CASE WHEN r.status = 'overdue' OR (r.status = 'borrowed' AND r.due_at < :now) THEN 1 ELSE 0 END)",
          'overdue_count',
        )
        .setParameter('now', now)
        .where('r.borrow_at >= :start AND r.borrow_at <= :end', { start, end })
        .groupBy('r.patron_id')
        .getRawMany();

    return {
      period: { from: start.toISOString(), to: end.toISOString() },
      circulation: {
        borrows_in_period: borrowsInPeriod,
        returns_in_period: returnsInPeriod,
        active_borrows: activeBorrows,
        overdue_borrows: overdueBorrows,
        overdue_rate_pct: overdueRatePct,
      },
      inventory_movement: {
        imports_in_period: importsInPeriod,
        damaged_count: damagedCount,
        lost_count: lostCount,
        disposed_count: disposedCount,
        maintenance_count: maintenanceCount,
      },
      top_borrowed_books: topRows.map((x) => ({
        book_id: x.book_id,
        title: x.title,
        author: x.author || 'Chưa rõ',
        borrow_count: Number(x.borrow_count) || 0,
      })),
      least_borrowed_books: leastRows.map((x) => ({
        book_id: x.book_id,
        title: x.title,
        author: x.author || 'Chưa rõ',
        borrow_count: Number(x.borrow_count) || 0,
      })),
      patron_borrows: patronRows.map((x) => ({
        patron_id: x.patron_id,
        borrow_count: Number(x.borrow_count) || 0,
        overdue_count: Number(x.overdue_count) || 0,
      })),
    };
  }
}
