import { Router } from 'express';
import multer from 'multer';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { AuthRequest, requireDynamicPermission } from '../../middlewares/auth';
import { HttpError } from '../../../../shared/error-handler';
import { BorrowRepository } from '../../repositories/BorrowRepository';
import { fetchGoogleBooks } from '../../clients/GoogleBooksClient';
import { Book } from '../../entities/Book';
import { ImportFilteredRowSchema, parseExcelRows } from './helpers';

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// GET /books/template
router.get('/books/template', async (req, res, next) => {
  try {
    const isFull = req.query.type === 'full' || req.query.type === 'detailed' || req.query.type === 'internal';
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Books Import');

    if (isFull) {
      ws.addRow([
        'ISBN',
        'Tên sách (Title)',
        'Tác giả (Author)',
        'Nhà xuất bản (Publisher)',
        'Năm XB (Published Date)',
        'Số lượng (Quantity)',
        'Đơn giá (Price)',
        'Thể loại (Categories)',
        'Số trang (Page Count)',
        'Vị trí kệ (Shelf Location)',
        'Mô tả (Description)',
      ]);
      ws.addRow([
        '9780544003415',
        'The Lord of the Rings',
        'J.R.R. Tolkien',
        'Houghton Mifflin',
        '1954',
        5,
        250000,
        'Văn học, Giả tưởng',
        1178,
        'Kệ A-01',
        'Bộ ba tiểu thuyết sử thi giả tưởng kinh điển.',
      ]);
      ws.addRow([
        '9780439708180',
        "Harry Potter and the Sorcerer's Stone",
        'J.K. Rowling',
        'Scholastic',
        '1998',
        3,
        180000,
        'Thiếu nhi, Phép thuật',
        309,
        'Kệ B-02',
        'Tập đầu tiên trong bộ truyện về cậu bé phù thủy.',
      ]);
      res.setHeader('Content-Disposition', 'attachment; filename=book_import_template_full.xlsx');
    } else {
      ws.addRow(['ISBN', 'Quantity', 'Price']);
      ws.addRow(['9780544003415', 2, 120000]);
      ws.addRow(['9780439708180', 3, 150000]);
      res.setHeader('Content-Disposition', 'attachment; filename=book_import_template.xlsx');
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    await wb.xlsx.write(res);
    res.end();
  } catch (error) {
    next(error);
  }
});

// GET /books/export
router.get('/books/export', requireDynamicPermission('books', 'print'), async (_req, res, next) => {
  try {
    const repo = new BorrowRepository();
    const MAX_EXPORT = 10000;
    const { items } = await repo.listBooks(0, MAX_EXPORT);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Books');
    ws.addRow(['ISBN', 'Title', 'Author', 'Total Copies', 'Available Copies', 'Shelf Location', 'Price (VND)', 'Created At']);

    const bookIds = items.map(b => b.id);
    const copyCounts = await repo.getCopyCountsByBookIds(bookIds);

    for (const book of items) {
      const counts = copyCounts.get(book.id) || { total: 0, available: 0 };
      ws.addRow([book.isbn, book.title, book.author || '', counts.total, counts.available, book.shelfLocation || '', book.price ?? '', book.createdAt?.toISOString?.() || '']);
    }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=books_export.xlsx');
    await wb.xlsx.write(res);
    res.end();
  } catch (error) {
    next(error);
  }
});

// POST /books/import/preview
router.post('/books/import/preview', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw new HttpError(400, 'Chi ho tro file Excel (.xlsx, .xls)');
    const rows = (await parseExcelRows(req.file.buffer)).slice(0, 100);
    const repo = new BorrowRepository();
    const existing = await repo.getBooksByIsbns(rows.map((row) => row.isbn));
    const offsets = await repo.getBarcodeOffsetsByBooks([...existing.keys()]);

    const mode = (req.body?.mode || req.query?.mode || 'auto') as string;
    const isInternalOnly = mode === 'internal' || String(req.body?.skip_google_books || '') === 'true';

    const booksNeedingMeta = isInternalOnly
      ? []
      : mode === 'isbn'
        ? [...new Set(rows.filter((r) => !existing.get(r.isbn)).map((r) => r.isbn))]
        : [...new Set(rows.filter((r) => !existing.get(r.isbn) && !r.title).map((r) => r.isbn))];

    const metaMap = new Map<string, any>();
    if (booksNeedingMeta.length > 0) {
      await Promise.all(
        booksNeedingMeta.map(async (isbn) => {
          try {
            const meta = await fetchGoogleBooks(isbn);
            if (meta) metaMap.set(isbn, meta);
          } catch {
            // ignore error to prevent blocking preview
          }
        })
      );
    }

    const preview = [];
    for (const row of rows) {
      const book = existing.get(row.isbn);
      const meta = book || row.title ? null : metaMap.get(row.isbn) || null;
      const offset = offsets.get(row.isbn) || 0;
      const finalTitle = row.title || book?.title || meta?.title || `ISBN: ${row.isbn}`;
      const finalAuthor = row.author || book?.author || meta?.author || null;
      const finalPublisher = row.publisher || book?.publisher || meta?.publisher || null;
      const finalPubDate = row.publishedDate || book?.publishedDate || meta?.publishedDate || null;
      const finalCategories = row.categories || book?.categories || meta?.categories || null;
      const finalPageCount = row.pageCount ?? book?.pageCount ?? meta?.pageCount ?? null;
      const finalCoverUrl = row.coverUrl || book?.coverUrl || meta?.coverUrl || null;
      const finalDesc = row.description || book?.description || meta?.description || null;
      const hasInfo = Boolean(book || row.title || meta);

      preview.push({
        isbn: row.isbn,
        quantity: row.quantity,
        price: row.price ?? (book?.price ? Number(book.price) : null),
        title: finalTitle,
        subtitle: row.subtitle || book?.subtitle || meta?.subtitle || null,
        author: finalAuthor,
        publisher: finalPublisher,
        published_date: finalPubDate,
        page_count: finalPageCount,
        categories: finalCategories,
        cover_url: finalCoverUrl,
        shelf_location: row.shelfLocation || book?.shelfLocation || null,
        description: finalDesc,
        average_rating: book?.averageRating ?? meta?.averageRating ?? null,
        language: book?.language || meta?.language || null,
        isbn10: book?.isbn10 || meta?.isbn10 || null,
        isbn13: book?.isbn13 || meta?.isbn13 || null,
        barcodes: Array.from({ length: row.quantity }, (_, i) => `LIB-${row.isbn}-${String(offset + i + 1).padStart(3, '0')}`),
        status: book ? 'exists' : hasInfo ? 'new' : 'warning',
        message: !hasInfo ? 'Khong co thong tin sach trong file va khong tim thay tren Google Books' : null,
      });
    }
    res.json({ rows: preview, total_rows: preview.length, valid_rows: preview.length, invalid_rows: 0 });
  } catch (error) {
    next(error);
  }
});

// POST /books/import
router.post('/books/import', requireDynamicPermission('books', 'create'), upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw new HttpError(400, 'Chi ho tro file Excel (.xlsx, .xls)');
    const rows = await parseExcelRows(req.file.buffer);
    const repo = new BorrowRepository();
    const existing = await repo.getBooksByIsbns(rows.map((row) => row.isbn));
    const offsets = await repo.getBarcodeOffsetsByBooks([...existing.keys()]);

    const mode = (req.body?.mode || req.query?.mode || 'auto') as string;
    const isInternalOnly = mode === 'internal' || String(req.body?.skip_google_books || '') === 'true';

    const booksNeedingMeta = isInternalOnly
      ? []
      : mode === 'isbn'
        ? [...new Set(rows.filter((r) => !existing.get(r.isbn)).map((r) => r.isbn))]
        : [...new Set(rows.filter((r) => !existing.get(r.isbn) && !r.title).map((r) => r.isbn))];

    const metaMap = new Map<string, any>();
    if (booksNeedingMeta.length > 0) {
      await Promise.all(
        booksNeedingMeta.map(async (isbn) => {
          try {
            const meta = await fetchGoogleBooks(isbn);
            if (meta) metaMap.set(isbn, meta);
          } catch {
            // ignore error
          }
        })
      );
    }

    const results = [];
    let imported = 0;
    let skipped = 0;
    let errors = 0;
    for (const row of rows) {
      try {
        let book = existing.get(row.isbn);
        let created = false;
        let noMeta = false;
        if (!book) {
          const meta = metaMap.get(row.isbn) || null;
          noMeta = !row.title && !meta;
          const finalTitle = row.title || meta?.title || `ISBN: ${row.isbn}`;
          const finalAuthor = row.author || meta?.author || undefined;
          const finalCoverUrl = row.coverUrl || meta?.coverUrl || undefined;
          const extra = (meta || row.price != null || row.publisher || row.publishedDate || row.categories || row.pageCount || row.description || row.subtitle) ? {
            subtitle: row.subtitle || meta?.subtitle || null,
            publisher: row.publisher || meta?.publisher || null,
            publishedDate: row.publishedDate || meta?.publishedDate || null,
            description: row.description || meta?.description || null,
            pageCount: row.pageCount ?? meta?.pageCount ?? null,
            categories: row.categories || meta?.categories || null,
            averageRating: meta?.averageRating ?? null,
            language: meta?.language ?? null,
            isbn10: meta?.isbn10 ?? null,
            isbn13: meta?.isbn13 ?? null,
            price: row.price ?? null,
          } : undefined;
          const upserted = await repo.upsertBook(row.isbn, finalTitle, finalAuthor, finalCoverUrl, extra);
          book = upserted.book;
          created = upserted.created;
          existing.set(row.isbn, book);
          offsets.set(row.isbn, 0);
        } else if (row.price !== null && row.price !== undefined) {
          await repo.updateBook(book.id, { price: row.price });
          book.price = row.price;
        }
        const offset = offsets.get(row.isbn) || 0;
        const barcodes = Array.from({ length: row.quantity }, (_, i) => `LIB-${row.isbn}-${String(offset + i + 1).padStart(3, '0')}`);
        offsets.set(row.isbn, offset + row.quantity);
        const shelf = row.shelfLocation || book.shelfLocation;
        const copies = await repo.createCopiesBatchWithSkip(book.id, barcodes, shelf);
        const status = created ? (noMeta ? 'warning' : 'imported') : copies.length ? 'updated' : 'skipped';
        if (status === 'skipped') skipped += 1; else imported += 1;
        results.push({ isbn: row.isbn, title: book.title, quantity: row.quantity, barcodes, status, message: `Them ${copies.length} ban sao${noMeta ? ' (khong co metadata)' : ''}` });
      } catch (error) {
        errors += 1;
        results.push({ isbn: row.isbn, title: '', quantity: row.quantity, barcodes: [], status: 'error', message: error instanceof Error ? error.message : 'Loi import' });
      }
    }
    res.json({ success: errors === 0, total_rows: rows.length, imported, skipped, errors, results });
  } catch (error) {
    next(error);
  }
});

// POST /books/import/filtered
router.post('/books/import/filtered', requireDynamicPermission('books', 'create'), async (req: AuthRequest, res, next) => {
  try {
    const { rows } = z.object({ rows: z.array(ImportFilteredRowSchema) }).parse(req.body);
    if (!rows.length) throw new HttpError(400, 'Khong co du lieu de import');
    const repo = new BorrowRepository();
    const isbns = rows.map((r) => r.isbn);
    const existingRaw = await repo.getBooksByIsbns(isbns);

    const existing = new Map<string, Book>();
    for (const [isbn, book] of existingRaw) {
      existing.set(isbn.replace(/[-\s]/g, ''), book);
    }

    const offsetsRaw = await repo.getBarcodeOffsetsByBooks([...existingRaw.keys()]);
    const offsets = new Map<string, number>();
    for (const [isbn, offset] of offsetsRaw) {
      offsets.set(isbn.replace(/[-\s]/g, ''), offset);
    }

    type AggregatedRow = typeof rows[0] & { totalQuantity: number };
    const aggregated = new Map<string, AggregatedRow>();
    for (const row of rows) {
      const key = row.isbn.replace(/[-\s]/g, '');
      const existingAgg = aggregated.get(key);
      if (existingAgg) {
        existingAgg.totalQuantity += row.quantity;
      } else {
        aggregated.set(key, { ...row, totalQuantity: row.quantity });
      }
    }

    const results = [];
    let imported = 0;
    let skipped = 0;
    let errors = 0;
    for (const [isbnKey, row] of aggregated) {
      try {
        let book = existing.get(isbnKey);
        let created = false;
        if (!book) {
          const title = row.title || `ISBN: ${isbnKey}`;
          const author = row.author || null;
          const coverUrl = row.cover_url || null;
          const upserted = await repo.upsertBook(row.isbn, title, author, coverUrl, {
            subtitle: row.subtitle ?? null,
            publisher: row.publisher ?? null,
            publishedDate: row.published_date ?? null,
            description: row.description ?? null,
            pageCount: row.page_count ?? null,
            categories: row.categories ?? null,
            averageRating: row.average_rating ?? null,
            language: row.language ?? null,
            isbn10: row.isbn10 ?? null,
            isbn13: row.isbn13 ?? null,
            price: row.price ?? null,
          });
          book = upserted.book;
          created = upserted.created;
          existing.set(isbnKey, book);
          offsets.set(isbnKey, 0);
        } else if (row.price !== null && row.price !== undefined) {
          await repo.updateBook(book.id, { price: row.price });
          book.price = row.price;
        }
        const offset = offsets.get(isbnKey) || 0;
        const barcodes = Array.from({ length: row.totalQuantity }, (_, i) => `LIB-${isbnKey}-${String(offset + i + 1).padStart(3, '0')}`);
        offsets.set(isbnKey, offset + row.totalQuantity);
        const copies = await repo.createCopiesBatchWithSkip(book.id, barcodes, book.shelfLocation);
        const status = created ? 'imported' : copies.length ? 'updated' : 'skipped';
        if (status === 'skipped') skipped += 1; else imported += 1;
        results.push({ isbn: row.isbn, title: book.title, quantity: row.totalQuantity, barcodes, status, message: `Them ${copies.length} ban sao` });
      } catch (error) {
        errors += 1;
        results.push({ isbn: row.isbn, title: '', quantity: row.totalQuantity, barcodes: [], status: 'error', message: error instanceof Error ? error.message : 'Loi import' });
      }
    }
    res.json({ success: errors === 0, total_rows: rows.length, imported, skipped, errors, results });
  } catch (error) {
    next(error);
  }
});

// POST /isbn-import/batch
router.post('/isbn-import/batch', requireDynamicPermission('books', 'create'), async (req: AuthRequest, res, next) => {
  try {
    const { items } = z.object({
      items: z.array(z.object({ isbn: z.string().min(1), quantity: z.number().int().min(1) })).min(1).max(50),
    }).parse(req.body);

    const repo = new BorrowRepository();
    const isbns = items.map((item) => item.isbn);
    const existing = await repo.getBooksByIsbns(isbns);
    const offsets = await repo.getBarcodeOffsetsByBooks([...existing.keys()]);
    const results = [];
    let imported = 0;
    let skipped = 0;
    let errors = 0;

    for (const item of items) {
      try {
        let book = existing.get(item.isbn);
        let created = false;
        let noMeta = false;
        if (!book) {
          const meta = await fetchGoogleBooks(item.isbn);
          noMeta = !meta;
          const upserted = await repo.upsertBook(item.isbn, meta?.title || `ISBN: ${item.isbn}`, meta?.author, meta?.coverUrl, meta ? {
            subtitle: meta.subtitle ?? null,
            publisher: meta.publisher ?? null,
            publishedDate: meta.publishedDate ?? null,
            description: meta.description ?? null,
            pageCount: meta.pageCount ?? null,
            categories: meta.categories ?? null,
            averageRating: meta.averageRating ?? null,
            language: meta.language ?? null,
            isbn10: meta.isbn10 ?? null,
            isbn13: meta.isbn13 ?? null,
          } : undefined);
          book = upserted.book;
          created = upserted.created;
          existing.set(item.isbn, book);
          offsets.set(item.isbn, 0);
        }
        const offset = offsets.get(item.isbn) || 0;
        const barcodes = Array.from({ length: item.quantity }, (_, i) => `LIB-${item.isbn}-${String(offset + i + 1).padStart(3, '0')}`);
        offsets.set(item.isbn, offset + item.quantity);
        const copies = await repo.createCopiesBatchWithSkip(book.id, barcodes, book.shelfLocation);
        const status = created ? (noMeta ? 'warning' : 'imported') : copies.length ? 'updated' : 'skipped';
        if (status === 'skipped') skipped += 1; else imported += 1;
        results.push({ isbn: item.isbn, title: book.title, quantity: item.quantity, barcodes, status, message: `Them ${copies.length} ban sao${noMeta ? ' (khong co metadata tu OpenLibrary)' : ''}` });
      } catch (error) {
        errors += 1;
        results.push({ isbn: item.isbn, title: '', quantity: item.quantity, barcodes: [], status: 'error', message: error instanceof Error ? error.message : 'Loi import' });
      }
    }
    res.json({ success: errors === 0, total_rows: items.length, imported, skipped, errors, results });
  } catch (error) {
    next(error);
  }
});

export default router;
