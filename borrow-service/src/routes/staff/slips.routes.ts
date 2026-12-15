import { Router } from 'express';
import { z } from 'zod';
import { In } from 'typeorm';
import { AuthRequest, requireDynamicPermission } from '../../middlewares/auth';
import { HttpError } from '../../../../shared/error-handler';
import { BorrowRepository } from '../../repositories/BorrowRepository';
import { getPatronAccessStatus, getPatronRawAccessStatus } from '../../clients/AccessServiceClient';
import { lookupPatronById, lookupPatronsByIds } from '../../clients/UserServiceClient';
import { serializeBorrowRecord, serializeBorrowSlip } from '../../services/serializers';
import { publishEvent } from '../../utils/eventPublisher';
import { config } from '../../config';
import { Book } from '../../entities/Book';
import { BookCopy } from '../../entities/BookCopy';
import { configService } from '../../services/ConfigService';
import { SlipService } from '../../services/SlipService';
import { borrowTrustService } from '../../services/BorrowTrustService';
import { assessCopyBorrowability, markCopyAsBorrowed } from '../../constants/copy';
import { patronSummary } from '../../utils/patron';
import { findCopyByBarcode } from '../../utils/barcode';
import { assertOperatorInsideLibrary, isKioskBorrowRequest } from '../../utils/operatorPresence';

const router = Router();

function assertCopyBorrowable(copy: { status?: string | null; condition?: string | null }) {
  const assessment = assessCopyBorrowability(copy);
  if (assessment.blocked) {
    throw new HttpError(409, assessment.reason || 'Bản sao không đủ điều kiện mượn');
  }
}

async function getOrCreateBookAndCopy(repo: BorrowRepository, barcode: string) {
  const existingCopy = await findCopyByBarcode(repo, barcode);
  if (existingCopy) return { book: existingCopy.book || await repo.getBookById(existingCopy.bookId), copy: existingCopy };
  return null;
}

// POST /slip/lookup
router.post('/slip/lookup', requireDynamicPermission('borrows', 'read'), async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      patron_id: z.string().min(1),
      items: z.array(z.object({
        barcode: z.string().min(1),
        isbn: z.string().optional(),
      })).min(1),
    }).parse(req.body);

    const isStaff = req.user?.role === 'admin' || req.user?.role === 'staff';
    const slipService = new SlipService();
    const result = await slipService.lookup(body.patron_id, body.items, isStaff);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// POST /slip/confirm
router.post('/slip/confirm', requireDynamicPermission('borrows', 'create'), async (req: AuthRequest, res, next) => {
  try {
    await assertOperatorInsideLibrary(req);
    const body = z.object({
      patron_id: z.string().min(1),
      items: z.array(z.object({
        barcode: z.string().min(1),
        isbn: z.string().optional(),
        book_id: z.string().uuid(),
        copy_id: z.string().uuid(),
      })).min(1),
      note: z.string().nullable().optional(),
      extra_confirmed: z.boolean().optional(),
    }).parse(req.body);

    const repo = new BorrowRepository();
    const patron = await lookupPatronById(body.patron_id);
    if (!patron) throw new HttpError(404, 'Không tìm thấy độc giả');

    const isStaff = req.user?.role === 'admin' || req.user?.role === 'staff';
    const accessStatus = isStaff
      ? await getPatronRawAccessStatus(body.patron_id)
      : await getPatronAccessStatus(body.patron_id);
    if (!accessStatus.inside) {
      if (accessStatus.isExpired) {
        throw new HttpError(403, `Phiên làm việc đã hết hạn (${config.maxEntryHours}h). Vui lòng vào lại qua cổng.`);
      }
      throw new HttpError(403, 'Độc giả không có mặt trong thư viện.');
    }

    const bookIds: string[] = [];
    const copyIds: (string | null)[] = [];
    const shelfLocations: (string | null)[] = [];

    const [allCopies, allBooks] = await Promise.all([
      repo.copies.find({ where: { id: In(body.items.map(item => item.copy_id)) } }),
      repo.books.find({ where: { id: In(body.items.map(item => item.book_id)) } }),
    ]);

    const copiesMap = new Map(allCopies.map(c => [c.id, c]));
    const booksMap = new Map(allBooks.map(b => [b.id, b]));

    for (const item of body.items) {
      const copy = copiesMap.get(item.copy_id);
      if (!copy) throw new HttpError(400, `Bản sao ${item.copy_id} không tồn tại`);
      if (copy.bookId !== item.book_id) throw new HttpError(400, 'Dữ liệu không hợp lệ: copy_id không khớp với book_id');

      const book = booksMap.get(item.book_id);
      if (!book) throw new HttpError(400, `Sach ${item.book_id} không tồn tại`);

      if (!copy.isAvailable) throw new HttpError(409, `Bản sao ${item.barcode} dang duoc muon`);
      const normCopyBarcode = (copy.barcode || '').replace(/[\s-]+/g, '').toLowerCase();
      const normItemBarcode = (item.barcode || '').replace(/[\s-]+/g, '').toLowerCase();
      if (normCopyBarcode !== normItemBarcode) throw new HttpError(400, 'Dữ liệu không hợp lệ: barcode không khớp');

      assertCopyBorrowable(copy);

      const active = await repo.getActiveBorrow(body.patron_id, book.id);
      if (active) throw new HttpError(409, `Sach "${book.title}" đã được độc giả này mượn`);

      bookIds.push(book.id);
      copyIds.push(copy.id);
      shelfLocations.push(copy.shelfLocation || book.shelfLocation);
    }

    const overdue = await repo.getOverdueBorrows(body.patron_id);
    if (overdue.length) throw new HttpError(409, 'Độc giả có sách quá hạn. Vui long tra sach truoc khi muon them.');

    if (await repo.hasUnpaidFinesForPatron(body.patron_id)) {
      throw new HttpError(409, 'Độc giả còn nợ tiền phạt hoặc bồi thường chưa thanh toán. Vui lòng thanh toán trước khi mượn thêm.');
    }

    const activeCount = await repo.countActiveBorrows(body.patron_id);
    const limits = await configService.getBorrowLimits();
    const trustAssessment = await borrowTrustService
      .assessPatron(body.patron_id, {
        requestedBooks: bookIds.map((id) => ({ bookId: id })),
        borrowDays: limits.maxBorrowDays,
      })
      .catch(() => null);

    const effectiveMaxBooks = trustAssessment ? trustAssessment.recommended_max_books : limits.maxBorrowBooks;
    if (activeCount + bookIds.length > effectiveMaxBooks) {
      throw new HttpError(
        409,
        trustAssessment && effectiveMaxBooks < limits.maxBorrowBooks
          ? `Điểm uy tín hiện tại (${trustAssessment.trust_score}/100 - ${trustAssessment.trust_label}) chỉ cho phép mượn tối đa ${effectiveMaxBooks} cuốn cùng lúc.`
          : `Qua gioi han muon sach (toi da ${effectiveMaxBooks} cuon)`,
      );
    }
    if (bookIds.length > limits.maxBorrowBooksPerSlip) throw new HttpError(409, `Moi phieu muon toi da ${limits.maxBorrowBooksPerSlip} cuon`);
    const isStaffConfirm = req.user?.role === 'admin' || req.user?.role === 'staff';
    if (isStaffConfirm && trustAssessment?.requires_extra_confirmation && !body.extra_confirmed) {
      throw new HttpError(
        409,
        `Độc giả đang ở mức Cảnh báo cao (${trustAssessment.trust_score}/100). Vui lòng xác nhận đã nhắc nhở độc giả trước khi lập phiếu.`,
      );
    }

    const { slip, records } = await repo.createSlip(body.patron_id, bookIds, copyIds, shelfLocations, req.user?.id, req.user?.email, body.note);

    const recordBookIds = records.map(r => r.bookId);
    const recordCopyIds = records.filter(r => r.copyId).map(r => r.copyId!);

    const [recordBooks, recordCopies] = await Promise.all([
      repo.books.find({ where: { id: In(recordBookIds) } }),
      recordCopyIds.length > 0 ? repo.copies.find({ where: { id: In(recordCopyIds) } }) : [],
    ]);

    const recordBooksMap = new Map(recordBooks.map(b => [b.id, b]));
    const recordCopiesMap = new Map(recordCopies.map(c => [c.id, c]));

    for (const record of records) {
      record.book = recordBooksMap.get(record.bookId)!;
      record.copy = record.copyId ? recordCopiesMap.get(record.copyId) || null : null;
    }

    for (const record of records) {
      publishEvent('book.borrowed', {
        bookId: record.bookId,
        title: record.book?.title,
        patronId: record.patronId,
        borrowRecordId: record.id,
        dueAt: record.dueAt,
      });
    }

    res.json({
      status: 'success',
      message: `Tao phieu muon thanh cong voi ${records.length} cuon. Han tra: ${slip.dueAt.toLocaleDateString('vi-VN')}.`,
      slip: { ...serializeBorrowSlip(slip), records: records.map(serializeBorrowRecord) },
    });
  } catch (error) {
    next(error);
  }
});

// POST /slip/create
router.post('/slip/create', requireDynamicPermission('borrows', 'create'), async (req: AuthRequest, res, next) => {
  try {
    await assertOperatorInsideLibrary(req);
    const body = z.object({
      patron_id: z.string().min(1),
      items: z.array(z.object({
        barcode: z.string().min(1),
        isbn: z.string().optional(),
      })).min(1),
      note: z.string().nullable().optional(),
      extra_confirmed: z.boolean().optional(),
    }).parse(req.body);

    if (await isKioskBorrowRequest(req)) {
      const accessStatus = await getPatronAccessStatus(body.patron_id);
      if (!accessStatus.inside) {
        if (accessStatus.isExpired) {
          throw new HttpError(403, `Phiên làm việc của độc giả đã hết hạn (${config.maxEntryHours}h). Vui lòng quét lại tại cổng vào.`, 'PATRON_ACCESS_EXPIRED');
        }
        throw new HttpError(403, 'Độc giả chưa có mặt trong thư viện. Vui lòng quét khuôn mặt tại cổng vào trước khi mượn sách.', 'PATRON_NOT_INSIDE');
      }
    }

    const repo = new BorrowRepository();
    const bookIds: string[] = [];
    const copyIds: (string | null)[] = [];
    const shelfLocations: (string | null)[] = [];

    for (const item of body.items) {
      const barcode = item.barcode.trim();
      const isbn = item.isbn?.trim();
      let book: Book | null | undefined;
      let copy: BookCopy | null | undefined;

      if (isbn || (/^\d+$/.test(barcode) && [10, 13].includes(barcode.length))) {
        const lookupIsbn = isbn || barcode;
        book = await repo.getBookByIsbn(lookupIsbn);
        if (!book) {
          const existingCopy = await findCopyByBarcode(repo, barcode);
          if (existingCopy) {
            book = existingCopy.book || await repo.getBookById(existingCopy.bookId);
            copy = existingCopy;
            if (!copy.isAvailable) throw new HttpError(409, `Bản sao ${barcode} dang duoc muon`);
          }
        }
        if (!book) {
          const result = await getOrCreateBookAndCopy(repo, barcode);
          if (!result) throw new HttpError(404, `Khong tim thay sach voi ma vach ${barcode} hoac ISBN ${lookupIsbn}`);
          book = result.book;
          copy = result.copy;
        } else if (!copy) {
          copy = await repo.getAvailableCopy(book.id);
          if (!copy) throw new HttpError(409, `Sach ${book.title} da het ban co the muon`);
        }
      } else {
        copy = await findCopyByBarcode(repo, barcode);
        if (!copy) throw new HttpError(404, `Khong tim thay ban sao voi ma vach ${barcode}`);
        book = copy.book || await repo.getBookById(copy.bookId);
        if (!book) throw new HttpError(404, 'Khong tim thay sach');
        if (!copy.isAvailable) throw new HttpError(409, `Bản sao ${barcode} dang duoc muon`);
      }

      if (!book || !copy) throw new HttpError(404, 'Khong tim thay sach');
      assertCopyBorrowable(copy);

      const active = await repo.getActiveBorrow(body.patron_id, book.id);
      if (active) throw new HttpError(409, `Sach "${book.title}" đã được độc giả này mượn`);

      bookIds.push(book.id);
      copyIds.push(copy.id);
      shelfLocations.push(copy.shelfLocation || book.shelfLocation);
    }

    const overdue = await repo.getOverdueBorrows(body.patron_id);
    if (overdue.length) throw new HttpError(409, 'Độc giả có sách quá hạn. Vui long tra sach truoc khi muon them.');

    if (await repo.hasUnpaidFinesForPatron(body.patron_id)) {
      throw new HttpError(409, 'Độc giả còn nợ tiền phạt hoặc bồi thường chưa thanh toán. Vui lòng thanh toán trước khi mượn thêm.');
    }

    const activeCount = await repo.countActiveBorrows(body.patron_id);
    const limits = await configService.getBorrowLimits();
    const trustAssessment = await borrowTrustService
      .assessPatron(body.patron_id, {
        requestedBooks: bookIds.map((id) => ({ bookId: id })),
        borrowDays: limits.maxBorrowDays,
      })
      .catch(() => null);

    const effectiveMaxBooks = trustAssessment ? trustAssessment.recommended_max_books : limits.maxBorrowBooks;
    if (activeCount + bookIds.length > effectiveMaxBooks) {
      throw new HttpError(
        409,
        trustAssessment && effectiveMaxBooks < limits.maxBorrowBooks
          ? `Điểm uy tín hiện tại (${trustAssessment.trust_score}/100 - ${trustAssessment.trust_label}) chỉ cho phép mượn tối đa ${effectiveMaxBooks} cuốn cùng lúc.`
          : `Qua gioi han muon sach (toi da ${effectiveMaxBooks} cuon)`,
      );
    }
    if (bookIds.length > limits.maxBorrowBooksPerSlip) throw new HttpError(409, `Moi phieu muon toi da ${limits.maxBorrowBooksPerSlip} cuon`);
    const isStaffConfirm = req.user?.role === 'admin' || req.user?.role === 'staff';
    if (isStaffConfirm && trustAssessment?.requires_extra_confirmation && !body.extra_confirmed) {
      throw new HttpError(
        409,
        `Độc giả đang ở mức Cảnh báo cao (${trustAssessment.trust_score}/100). Vui lòng xác nhận đã nhắc nhở độc giả trước khi lập phiếu.`,
      );
    }

    const validCopyIds = copyIds.filter((id): id is string => id !== null);
    const allCopies = validCopyIds.length > 0 ? await repo.copies.find({ where: { id: In(validCopyIds) } }) : [];
    const copiesMap = new Map(allCopies.map(c => [c.id, c]));
    const copiesToUpdate = validCopyIds.map(id => copiesMap.get(id)).filter(Boolean) as BookCopy[];
    for (const copy of copiesToUpdate) {
      markCopyAsBorrowed(copy);
      copy.updatedAt = new Date();
    }
    if (copiesToUpdate.length > 0) {
      await repo.copies.save(copiesToUpdate);
    }

    const { slip, records } = await repo.createSlip(body.patron_id, bookIds, copyIds, shelfLocations, req.user?.id, req.user?.email, body.note);

    const recordBookIds = records.map(r => r.bookId);
    const recordCopyIds = records.filter(r => r.copyId).map(r => r.copyId!);

    const [recordBooks, recordCopies] = await Promise.all([
      repo.books.find({ where: { id: In(recordBookIds) } }),
      recordCopyIds.length > 0 ? repo.copies.find({ where: { id: In(recordCopyIds) } }) : [],
    ]);

    const recordBooksMap = new Map(recordBooks.map(b => [b.id, b]));
    const recordCopiesMap = new Map(recordCopies.map(c => [c.id, c]));

    for (const record of records) {
      record.book = recordBooksMap.get(record.bookId)!;
      record.copy = record.copyId ? recordCopiesMap.get(record.copyId) || null : null;
    }

    for (const record of records) {
      publishEvent('book.borrowed', {
        bookId: record.bookId,
        title: record.book?.title,
        patronId: record.patronId,
        borrowRecordId: record.id,
        dueAt: record.dueAt,
      });
    }

    res.json({
      status: 'success',
      message: `Tao phieu muon thanh cong voi ${records.length} cuon. Han tra: ${slip.dueAt.toLocaleDateString('vi-VN')}.`,
      slip: { ...serializeBorrowSlip(slip), records: records.map(serializeBorrowRecord) },
    });
  } catch (error) {
    next(error);
  }
});

// GET /slips
router.get('/slips', requireDynamicPermission('borrows', 'read'), async (req, res, next) => {
  try {
    const query = z.object({
      status: z.enum(['all', 'active', 'returned', 'overdue']).optional().default('all'),
      search: z.string().optional(),
      skip: z.coerce.number().int().min(0).optional().default(0),
      limit: z.coerce.number().int().min(1).max(200).optional().default(20),
    }).parse(req.query);

    const repo = new BorrowRepository();
    const rows = await repo.getAllSlipsWithStats();
    const patronIds = Array.from(new Set(rows.map((r) => r.slip.patronId).filter(Boolean)));
    const patronMap = patronIds.length > 0 ? await lookupPatronsByIds(patronIds) : new Map();

    const searchQ = (query.search || '').trim().toLowerCase();
    const enriched = rows.map((row) => {
      const rawPatron = patronMap.get(row.slip.patronId) || null;
      const patron = rawPatron
        ? patronSummary(rawPatron)
        : { id: row.slip.patronId, full_name: null, student_code: row.slip.patronId, email: null, card_number: null, current_status: null };
      const slipCode = `SLIP-${row.slip.id.slice(0, 8).toUpperCase()}`;
      return {
        ...serializeBorrowSlip(row.slip),
        slip_code: slipCode,
        total_items: row.total_items,
        unreturned_count: row.unreturned_count,
        overdue_count: row.overdue_count,
        effective_status: row.effective_status,
        patron,
      };
    });

    const searched = searchQ
      ? enriched.filter((item) =>
          item.id.toLowerCase().includes(searchQ)
          || item.slip_code.toLowerCase().includes(searchQ)
          || (item.patron.full_name || '').toLowerCase().includes(searchQ)
          || (item.patron.student_code || '').toLowerCase().includes(searchQ)
          || (item.patron.email || '').toLowerCase().includes(searchQ),
        )
      : enriched;

    const counts = {
      all: searched.length,
      active: searched.filter((i) => i.effective_status === 'active').length,
      returned: searched.filter((i) => i.effective_status === 'returned').length,
      overdue: searched.filter((i) => i.effective_status === 'overdue').length,
    };

    const filtered = query.status === 'all'
      ? searched
      : searched.filter((i) => i.effective_status === query.status);

    res.json({ items: filtered.slice(query.skip, query.skip + query.limit), total: filtered.length, counts });
  } catch (error) {
    next(error);
  }
});

// GET /slips/:id
router.get('/slips/:id', requireDynamicPermission('borrows', 'read'), async (req, res, next) => {
  try {
    const slipId = z.string().uuid().parse(req.params.id);
    const repo = new BorrowRepository();
    const slip = await repo.getSlipById(slipId);
    if (!slip) throw new HttpError(404, 'Không tìm thấy phiếu mượn');

    const records = await repo.getRecordsBySlipId(slipId);
    const patronMap = await lookupPatronsByIds([slip.patronId]);
    const rawPatron = patronMap.get(slip.patronId) || null;
    const patron = rawPatron
      ? patronSummary(rawPatron)
      : { id: slip.patronId, full_name: null, student_code: slip.patronId, email: null, card_number: null, current_status: null };

    const now = Date.now();
    const unreturnedCount = records.filter((r) => !r.returnAt && ['borrowed', 'overdue'].includes(r.status)).length;
    const overdueCount = records.filter((r) => !r.returnAt && ['borrowed', 'overdue'].includes(r.status) && new Date(r.dueAt).getTime() < now).length;
    const effectiveStatus: 'active' | 'returned' | 'overdue' =
      slip.status === 'closed' || (records.length > 0 && unreturnedCount === 0)
        ? 'returned'
        : overdueCount > 0 || new Date(slip.dueAt).getTime() < now
          ? 'overdue'
          : 'active';

    res.json({
      slip: {
        ...serializeBorrowSlip(slip),
        slip_code: `SLIP-${slip.id.slice(0, 8).toUpperCase()}`,
        total_items: records.length || slip.totalItems,
        unreturned_count: unreturnedCount,
        overdue_count: overdueCount,
        effective_status: effectiveStatus,
      },
      patron,
      records: records.map(serializeBorrowRecord),
    });
  } catch (error) {
    next(error);
  }
});

export default router;
