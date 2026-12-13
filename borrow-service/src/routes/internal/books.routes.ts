import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { AppDataSource } from '../../data-source';
import { Book } from '../../entities/Book';
import { BorrowRepository } from '../../repositories/BorrowRepository';
import { fetchGoogleBooks } from '../../clients/GoogleBooksClient';

const router = Router();
const books = () => AppDataSource.getRepository(Book);

const quantitySchema = z.object({
  quantity: z.coerce.number().int().min(1).max(1000),
});

router.get('/shelves', async (req: Request, res: Response) => {
  const { book_id } = req.query;
  try {
    let shelfBooks: Book[];
    if (book_id) {
      const book = await books().findOne({ where: { id: book_id as string } });
      shelfBooks = book ? [book] : [];
    } else {
      shelfBooks = await books().find({ order: { shelfLocation: 'ASC' } });
    }

    const grouped: Record<string, any[]> = {};
    for (const book of shelfBooks) {
      const loc = book.shelfLocation || 'Unknown';
      if (!grouped[loc]) grouped[loc] = [];
      grouped[loc].push({
        id: book.id,
        title: book.title,
        author: book.author,
        isbn: book.isbn,
        shelf_location: book.shelfLocation,
        is_available: book.isAvailable,
      });
    }

    res.json(grouped);
  } catch (error) {
    console.error('Error fetching shelf data:', error);
    res.status(500).json({ detail: 'Internal server error' });
  }
});

router.get('/books/search', async (req: Request, res: Response) => {
  const { query } = req.query;
  try {
    const qb = books().createQueryBuilder('book');
    if (query) {
      qb.where('book.title ILIKE :q OR book.author ILIKE :q OR book.isbn ILIKE :q OR book.categories ILIKE :q', { q: `%${query}%` });
    }
    const results = await qb.orderBy('book.title', 'ASC').limit(20).getMany();

    const serialized = results.map(b => ({
      id: b.id,
      title: b.title,
      author: b.author,
      isbn: b.isbn,
      categories: b.categories,
      shelf_location: b.shelfLocation,
      is_available: b.isAvailable,
    }));

    res.json(serialized);
  } catch (error) {
    console.error('Error searching books:', error);
    res.status(500).json({ detail: 'Internal server error' });
  }
});

router.get('/books/lookup', async (req: Request, res: Response) => {
  const { isbn, query } = req.query;
  try {
    const searchValue = (isbn || query || '').toString().trim();
    if (!searchValue) {
      res.status(400).json({ success: false, detail: 'isbn or query is required' });
      return;
    }

    const existing = await books().findOne({ where: { isbn: searchValue } });
    if (existing) {
      res.json({
        success: true,
        source: 'database',
        data: {
          id: existing.id,
          title: existing.title,
          author: existing.author,
          isbn: existing.isbn,
          categories: existing.categories,
          description: existing.description,
          cover_url: existing.coverUrl,
          shelf_location: existing.shelfLocation,
          is_available: existing.isAvailable,
        },
      });
      return;
    }

    const googleData = await fetchGoogleBooks(searchValue);
    if (googleData) {
      res.json({
        success: true,
        source: 'google_books',
        data: {
          title: googleData.title,
          author: googleData.author,
          isbn: googleData.isbn13 || googleData.isbn10 || searchValue,
          categories: googleData.categories,
          description: googleData.description,
          cover_url: googleData.coverUrl,
          publisher: googleData.publisher,
          published_date: googleData.publishedDate,
          page_count: googleData.pageCount,
          language: googleData.language,
        },
      });
      return;
    }

    res.json({ success: false, source: 'not_found', data: null });
  } catch (error) {
    console.error('Error looking up book:', error);
    res.status(500).json({ success: false, detail: 'Internal server error' });
  }
});

router.post('/books', async (req: Request, res: Response) => {
  try {
    const { isbn, title, author, shelf_location, categories, description, cover_url } = req.body;

    if (!isbn || !title) {
      res.status(400).json({ success: false, detail: 'isbn and title are required' });
      return;
    }

    const { quantity } = quantitySchema.parse({ quantity: req.body.quantity ?? 1 });

    const repo = new BorrowRepository();
    const existing = await books().findOne({ where: { isbn } });

    if (existing) {
      res.status(409).json({
        success: false,
        detail: `Sách với ISBN ${isbn} đã tồn tại trong hệ thống`,
        data: { book_id: existing.id, title: existing.title },
      });
      return;
    }

    const upserted = await repo.upsertBook(isbn, title, author || null, cover_url || null, {
      categories: categories || null,
      description: description || null,
    });

    const book = upserted.book;
    const barcodes = Array.from({ length: quantity }, (_, i) => `LIB-${isbn}-${String(i + 1).padStart(3, '0')}`);

    if (shelf_location) {
      book.shelfLocation = shelf_location;
      await books().save(book);
    }

    const copies = await repo.createCopiesBatchWithSkip(book.id, barcodes, shelf_location || undefined);

    res.json({
      success: true,
      message: `Đã thêm sách "${book.title}" với ${copies.length} bản sao`,
      data: {
        book_id: book.id,
        title: book.title,
        author: book.author,
        isbn: book.isbn,
        shelf_location: book.shelfLocation,
        quantity: copies.length,
        barcodes,
      },
    });
  } catch (error: any) {
    if (error?.name === 'ZodError') {
      res.status(400).json({ success: false, detail: error.issues?.[0]?.message || 'Validation error' });
      return;
    }
    console.error('Error creating book:', error);
    res.status(500).json({ success: false, detail: 'Internal server error' });
  }
});

router.put('/books/:book_id/quantity', async (req: Request, res: Response) => {
  try {
    const { book_id } = req.params;
    const { quantity } = quantitySchema.parse(req.body);

    const book = await books().findOne({ where: { id: book_id } });
    if (!book) {
      res.status(404).json({ success: false, detail: 'Không tìm thấy sách' });
      return;
    }

    const repo = new BorrowRepository();
    const total = await repo.countCopies(book.id);
    const available = await repo.countCopies(book.id, true);
    const borrowed = total - available;

    if (quantity < borrowed) {
      res.status(400).json({
        success: false,
        detail: `Không thể giảm xuống ${quantity}. Hiện có ${borrowed} bản đang được mượn`,
      });
      return;
    }

    if (quantity > total) {
      const offset = await repo.getMaxBarcodeNumberForBook(book);
      const barcodes = Array.from({ length: quantity - total }, (_, i) => `LIB-${book.isbn}-${String(offset + i + 1).padStart(3, '0')}`);
      await repo.createCopiesBatchWithSkip(book.id, barcodes, book.shelfLocation);
    } else if (quantity < total) {
      const copies = await repo.getAvailableCopiesByBarcodeDesc(book.id);
      await repo.deleteCopies(copies.slice(0, total - quantity));
    }

    const nextTotal = await repo.countCopies(book.id);
    const nextAvailable = await repo.countCopies(book.id, true);

    res.json({
      success: true,
      message: `Đã cập nhật số lượng sách "${book.title}" từ ${total} xuống ${nextTotal}`,
      data: {
        book_id: book.id,
        title: book.title,
        isbn: book.isbn,
        old_quantity: total,
        new_quantity: nextTotal,
        available: nextAvailable,
        borrowed,
      },
    });
  } catch (error: any) {
    if (error?.name === 'ZodError') {
      res.status(400).json({ success: false, detail: error.issues?.[0]?.message || 'Validation error' });
      return;
    }
    console.error('Error updating book quantity:', error);
    res.status(500).json({ success: false, detail: 'Internal server error' });
  }
});

/** Aggregate trending borrows and optional co-borrow signals for recommendation ranking. */
router.get('/books/trending-stats', async (req: Request, res: Response) => {
  try {
    const rawDays = Number(req.query.days ?? 30);
    const days = Number.isFinite(rawDays) ? Math.min(365, Math.max(1, Math.floor(rawDays))) : 30;
    const rawLimit = Number(req.query.limit ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50;

    const trendingRows: Array<{
      book_id: string;
      borrow_count: string;
      unique_patrons: string;
      last_borrowed_at: string;
    }> = await AppDataSource.query(
      `SELECT br.book_id,
              COUNT(*)::int AS borrow_count,
              COUNT(DISTINCT br.patron_id)::int AS unique_patrons,
              MAX(br.borrow_at) AS last_borrowed_at
       FROM borrow_records br
       WHERE br.borrow_at >= NOW() - ($1::int || ' days')::interval
       GROUP BY br.book_id
       ORDER BY borrow_count DESC, last_borrowed_at DESC
       LIMIT $2`,
      [days, limit],
    );

    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const seedBookIds = String(req.query.seedBookIds || '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => uuidRe.test(s))
      .slice(0, 20);

    let coBorrowed: Array<{ book_id: string; co_borrow_count: number }> = [];
    if (seedBookIds.length > 0) {
      const coRows: Array<{ book_id: string; co_borrow_count: string }> = await AppDataSource.query(
        `SELECT br2.book_id,
                COUNT(DISTINCT br2.patron_id)::int AS co_borrow_count
         FROM borrow_records br1
         INNER JOIN borrow_records br2
           ON br2.patron_id = br1.patron_id
          AND br2.book_id <> ALL($1::uuid[])
         WHERE br1.book_id = ANY($1::uuid[])
         GROUP BY br2.book_id
         ORDER BY co_borrow_count DESC
         LIMIT $2`,
        [seedBookIds, limit],
      );
      coBorrowed = coRows.map((r) => ({
        book_id: r.book_id,
        co_borrow_count: Number(r.co_borrow_count) || 0,
      }));
    }

    res.json({
      days,
      trending: trendingRows.map((r) => ({
        book_id: r.book_id,
        borrow_count: Number(r.borrow_count) || 0,
        unique_patrons: Number(r.unique_patrons) || 0,
        last_borrowed_at: r.last_borrowed_at,
      })),
      co_borrowed: coBorrowed,
    });
  } catch (error) {
    console.error('Error fetching trending book stats:', error);
    res.status(500).json({ detail: 'Internal server error' });
  }
});

export default router;
