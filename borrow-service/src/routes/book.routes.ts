import { Router } from 'express';
import { z } from 'zod';
import { auth, AuthRequest, requireDynamicPermission } from '../middlewares/auth';
import { HttpError } from '../../../shared/error-handler';
import { AppDataSource } from '../data-source';
import { BorrowRepository } from '../repositories/BorrowRepository';
import { fetchGoogleBooks } from '../clients/GoogleBooksClient';
import { serializeBookWithStats } from '../services/serializers';
import excelRouter from './books/excel.routes';
import copiesRouter from './books/copies.routes';

const router = Router();
router.use(auth);

// Specific sub-routers MUST be mounted before dynamic `/books/:book_id`
router.use(excelRouter);
router.use(copiesRouter);

// GET /book/:isbn
router.get('/book/:isbn', async (req, res, next) => {
  try {
    const repo = new BorrowRepository();
    let book = await repo.getBookByIsbn(req.params.isbn.trim());
    if (!book) {
      const meta = await fetchGoogleBooks(req.params.isbn);
      if (!meta) throw new HttpError(404, 'Khong tim thay sach');
      book = await repo.createBook(req.params.isbn, meta.title, meta.author, meta.coverUrl, undefined, {
        subtitle: meta.subtitle,
        publisher: meta.publisher,
        publishedDate: meta.publishedDate,
        description: meta.description,
        pageCount: meta.pageCount,
        categories: meta.categories,
        averageRating: meta.averageRating,
        language: meta.language,
        isbn10: meta.isbn10,
        isbn13: meta.isbn13,
      });
    }
    const total = await repo.countCopies(book.id);
    const available = await repo.countCopies(book.id, true);
    res.json(serializeBookWithStats(book, total, available));
  } catch (error) {
    next(error);
  }
});

// GET /books
router.get('/books', async (req, res, next) => {
  try {
    const skip = Number(req.query.skip || 0);
    const limit = Number(req.query.limit || 20);
    const search = req.query.search as string | undefined;
    const repo = new BorrowRepository();
    const { items, total, stats } = await repo.listBooks(skip, limit, search);
    const aggregateStats = await repo.getAggregateStats();
    res.json({
      items: items.map((book) => {
        const stat = stats.get(book.id) || { total: 0, available: 0 };
        return serializeBookWithStats(book, stat.total, stat.available);
      }),
      total,
      skip,
      limit,
      aggregateStats,
    });
  } catch (error) {
    next(error);
  }
});

// GET /books/trending — Public-to-authenticated trending books for Kiosk Home / Discovery
router.get('/books/trending', async (req, res, next) => {
  try {
    const rawDays = Number(req.query.days ?? 30);
    const days = Number.isFinite(rawDays) ? Math.min(365, Math.max(1, Math.floor(rawDays))) : 30;
    const rawLimit = Number(req.query.limit ?? 12);
    const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 12;

    const repo = new BorrowRepository();
    const rows: Array<{
      book_id: string;
      borrow_count: string;
    }> = await AppDataSource.query(
      `SELECT br.book_id, COUNT(*)::int AS borrow_count
       FROM borrow_records br
       WHERE br.borrow_at >= NOW() - ($1::int || ' days')::interval
       GROUP BY br.book_id
       ORDER BY borrow_count DESC
       LIMIT $2`,
      [days, limit],
    );

    const countMap = new Map(rows.map((r) => [r.book_id, Number(r.borrow_count) || 0]));
    const { items, stats } = await repo.listBooks(0, Math.max(limit, 50));

    const ranked = items
      .map((book) => {
        const stat = stats.get(book.id) || { total: 0, available: 0 };
        const serialized = serializeBookWithStats(book, stat.total, stat.available);
        return {
          ...serialized,
          borrow_count: countMap.get(book.id) || 0,
        };
      })
      .sort((a, b) => (b.borrow_count - a.borrow_count) || ((b.available_copies || 0) - (a.available_copies || 0)))
      .slice(0, limit);

    res.json({ days, items: ranked });
  } catch (error) {
    next(error);
  }
});

// GET /books/search
router.get('/books/search', async (req, res, next) => {
  try {
    const q = String(req.query.q || '');
    if (!q) throw new HttpError(400, 'q is required');
    const { items, stats } = await new BorrowRepository().listBooks(0, 20, q);
    res.json(items.map((book) => {
      const stat = stats.get(book.id) || { total: 0, available: 0 };
      return serializeBookWithStats(book, stat.total, stat.available);
    }));
  } catch (error) {
    next(error);
  }
});

// GET /books/:book_id
router.get('/books/:book_id', async (req, res, next) => {
  try {
    const repo = new BorrowRepository();
    const book = await repo.getBookById(req.params.book_id);
    if (!book) throw new HttpError(404, 'Sách không tồn tại');
    const total = await repo.countCopies(book.id);
    const available = await repo.countCopies(book.id, true);
    res.json(serializeBookWithStats(book, total, available));
  } catch (error) {
    next(error);
  }
});

// PUT /books/:book_id
router.put('/books/:book_id', requireDynamicPermission('books', 'update'), async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      title: z.string().min(1).optional(),
      subtitle: z.string().nullable().optional(),
      author: z.string().nullable().optional(),
      publisher: z.string().nullable().optional(),
      published_date: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      page_count: z.coerce.number().int().nullable().optional(),
      categories: z.string().nullable().optional(),
      average_rating: z.coerce.number().min(0).max(5).nullable().optional(),
      language: z.string().nullable().optional(),
      shelf_location: z.string().nullable().optional(),
      cover_url: z.string().nullable().optional(),
      price: z.coerce.number().min(0).nullable().optional(),
    }).parse(req.body);
    const repo = new BorrowRepository();
    const book = await repo.getBookById(req.params.book_id);
    if (!book) throw new HttpError(404, 'Khong tim thay sach');
    const fields: Record<string, any> = {};
    if (body.title !== undefined) fields.title = body.title;
    if (body.subtitle !== undefined) fields.subtitle = body.subtitle;
    if (body.author !== undefined) fields.author = body.author;
    if (body.publisher !== undefined) fields.publisher = body.publisher;
    if (body.published_date !== undefined) fields.publishedDate = body.published_date;
    if (body.description !== undefined) fields.description = body.description;
    if (body.page_count !== undefined) fields.pageCount = body.page_count;
    if (body.categories !== undefined) fields.categories = body.categories;
    if (body.average_rating !== undefined) fields.averageRating = body.average_rating;
    if (body.language !== undefined) fields.language = body.language;
    if (body.shelf_location !== undefined) fields.shelfLocation = body.shelf_location;
    if (body.cover_url !== undefined) fields.coverUrl = body.cover_url;
    if (body.price !== undefined) fields.price = body.price;
    const updated = await repo.updateBook(book.id, fields);
    if (!updated) throw new HttpError(500, 'Cập nhật sách thất bại');
    const total = await repo.countCopies(book.id);
    const available = await repo.countCopies(book.id, true);
    res.json(serializeBookWithStats(updated, total, available));
  } catch (error) {
    next(error);
  }
});

// PUT /books/:book_id/quantity
router.put('/books/:book_id/quantity', requireDynamicPermission('books', 'update'), async (req, res, next) => {
  try {
    const { quantity } = z.object({ quantity: z.number().int() }).parse(req.body);
    const repo = new BorrowRepository();
    const book = await repo.getBookById(req.params.book_id);
    if (!book) throw new HttpError(404, 'Khong tim thay sach');
    const total = await repo.countCopies(book.id);
    const available = await repo.countCopies(book.id, true);
    const borrowed = total - available;
    if (quantity < 1) throw new HttpError(400, 'So luong phai lon hon 0');
    if (quantity < borrowed) throw new HttpError(400, `Chi co the giam xuong toi thieu ${borrowed} ban (${borrowed} ban dang duoc muon)`);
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
    res.json(serializeBookWithStats(book, nextTotal, nextAvailable));
  } catch (error) {
    next(error);
  }
});

// POST /books/delete
router.post('/books/delete', requireDynamicPermission('books', 'delete'), async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({ book_ids: z.array(z.string().uuid()) }).parse(req.body);
    if (body.book_ids.length > 50) throw new HttpError(400, 'Toi da 50 sach mot lan');
    const repo = new BorrowRepository();
    const result = await repo.bulkDeleteBooks(body.book_ids);
    if (body.book_ids.length > 0 && result.deleted === 0 && result.errors.length > 0) {
      res.status(409).json({ ...result, success: false, error: result.errors[0] });
      return;
    }
    res.json({ ...result, success: result.deleted > 0 && result.errors.length === 0 });
  } catch (error) {
    next(error);
  }
});

// POST /books/bulk-price
router.post('/books/bulk-price', requireDynamicPermission('books', 'update'), async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      book_ids: z.array(z.string().uuid()).min(1).max(200),
      price: z.coerce.number().min(0),
    }).parse(req.body);
    const repo = new BorrowRepository();
    const result = await repo.bulkUpdateBookPrices(body.book_ids, body.price);
    res.json({ success: true, updated: result.updated });
  } catch (error) {
    next(error);
  }
});

export default router;
