import { Router } from 'express';
import { z } from 'zod';
import { AuthRequest, requireDynamicPermission } from '../../middlewares/auth';
import { HttpError } from '../../../../shared/error-handler';
import { BorrowRepository } from '../../repositories/BorrowRepository';
import { serializeCopy } from '../../services/serializers';
import { normalizeCondition, normalizeCopyStatus } from '../../constants/copy';

const router = Router();

// GET /books/:book_id/copies
router.get('/books/:book_id/copies', requireDynamicPermission('books', 'read'), async (req, res, next) => {
  try {
    const repo = new BorrowRepository();
    const book = await repo.getBookById(req.params.book_id);
    if (!book) throw new HttpError(404, 'Sách không tồn tại');
    const items = await repo.listCopiesByBook(book.id);
    res.json({ items: items.map(serializeCopy), total: items.length });
  } catch (error) {
    next(error);
  }
});

// POST /copies
router.post('/copies', requireDynamicPermission('books', 'create'), async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      book_id: z.string().uuid(),
      barcode: z.string().min(1).optional(),
      shelf_location: z.string().nullable().optional(),
      condition: z.string().optional(),
      status: z.string().optional(),
      imported_at: z.string().nullable().optional(),
    }).parse(req.body);

    const condition = normalizeCondition(body.condition);
    const status = normalizeCopyStatus(body.status);

    const repo = new BorrowRepository();
    const book = await repo.getBookById(body.book_id);
    if (!book) throw new HttpError(404, 'Sách không tồn tại');

    let barcode = body.barcode?.trim();
    if (!barcode) {
      const offset = await repo.getMaxBarcodeNumberForBook(book);
      barcode = `LIB-${book.isbn}-${String(offset + 1).padStart(3, '0')}`;
    }

    let copy;
    try {
      copy = await repo.createCopy(book.id, barcode, body.shelf_location ?? null, {
        condition,
        status,
        importedAt: body.imported_at ? new Date(body.imported_at) : undefined,
      });
    } catch (error: any) {
      if (error?.code === '23505') throw new HttpError(400, `Mã vạch "${barcode}" đã tồn tại`);
      throw error;
    }

    res.status(201).json({ copy: serializeCopy(copy) });
  } catch (error) {
    next(error);
  }
});

// PATCH /copies/:id
router.patch('/copies/:id', requireDynamicPermission('books', 'update'), async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      condition: z.string().optional(),
      status: z.string().optional(),
      shelf_location: z.string().nullable().optional(),
      barcode: z.string().min(1).optional(),
      note: z.string().optional(),
    }).parse(req.body);

    const condition = body.condition !== undefined ? normalizeCondition(body.condition) : undefined;
    const status = body.status !== undefined ? normalizeCopyStatus(body.status) : undefined;

    const repo = new BorrowRepository();
    const copy = await repo.getCopyById(req.params.id);
    if (!copy) throw new HttpError(404, 'Bản sao không tồn tại');

    const fields: Record<string, any> = {};
    if (condition !== undefined) fields.condition = condition;
    if (status !== undefined) fields.status = status;
    if (body.shelf_location !== undefined) fields.shelfLocation = body.shelf_location;
    if (body.barcode !== undefined) fields.barcode = body.barcode;

    const conditionChanged = condition !== undefined && condition !== copy.condition;

    if (conditionChanged) {
      const previous = copy.condition || 'good';
      await repo.insertConditionHistory(
        copy.id,
        condition!,
        req.user?.id || null,
        body.note || `${previous} → ${condition}`,
      );
    }

    const updated = await repo.updateCopy(copy.id, fields);
    if (!updated) throw new HttpError(500, 'Cập nhật bản sao thất bại');

    res.json({ copy: serializeCopy(updated) });
  } catch (error) {
    next(error);
  }
});

// DELETE /copies/:id
router.delete('/copies/:id', requireDynamicPermission('books', 'delete'), async (req, res, next) => {
  try {
    const repo = new BorrowRepository();
    await repo.disposeCopy(req.params.id);
    res.json({ success: true, deleted: 1 });
  } catch (error) {
    next(error);
  }
});

// POST /copies/bulk-dispose — permanently remove lost/damaged copies
router.post('/copies/bulk-dispose', requireDynamicPermission('books', 'delete'), async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      copy_ids: z.array(z.string().uuid()).min(1).max(200),
    }).parse(req.body);
    const repo = new BorrowRepository();
    const result = await repo.disposeCopies(body.copy_ids);
    res.json({ success: result.skipped.length === 0, deleted: result.deleted.length, deleted_ids: result.deleted, skipped: result.skipped });
  } catch (error) {
    next(error);
  }
});

// GET /barcodes
router.get('/barcodes', async (req, res, next) => {
  try {
    const repo = new BorrowRepository();
    const qb = repo.copies.createQueryBuilder('copy').orderBy('copy.createdAt', 'DESC').limit(200);
    if (req.query.book_id) qb.andWhere('copy.bookId = :bookId', { bookId: req.query.book_id });
    if (String(req.query.available_only || 'false') === 'true') qb.andWhere('copy.isAvailable = true');
    const copies = await qb.getMany();
    res.json(copies.map(serializeCopy));
  } catch (error) {
    next(error);
  }
});

export default router;
