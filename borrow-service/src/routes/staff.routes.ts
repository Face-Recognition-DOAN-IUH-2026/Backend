import { Router } from 'express';
import { z } from 'zod';
import { In } from 'typeorm';
import { auth, AuthRequest, requireRole, requireDynamicPermission } from '../middlewares/auth';
import { HttpError } from '../../../shared/error-handler';
import { BorrowRepository } from '../repositories/BorrowRepository';
import { isPatronInside, getPatronAccessStatus, getPatronRawAccessStatus } from '../clients/AccessServiceClient';
import { lookupPatronById, lookupPatronByStudentCode, lookupPatronsByIds, PatronSummary } from '../clients/UserServiceClient';
import { serializeBook, serializeBookWithStats, serializeBorrowRecord, serializeBorrowSlip, serializeCopy } from '../services/serializers';
import { publishEvent } from '../utils/eventPublisher';
import { config } from '../config';
import { Book } from '../entities/Book';
import { BookCopy } from '../entities/BookCopy';
import { configService } from '../services/ConfigService';
import { ReturnService } from '../services/ReturnService';
import { SlipService } from '../services/SlipService';
import { CONDITION_CODES, assessCopyBorrowability, markCopyAsBorrowed } from '../constants/copy';
import { patronIdFrom, patronSummary } from '../utils/patron';
import { findCopyByBarcode, sanitizeBarcode } from '../utils/barcode';

const router = Router();
router.use(auth);


/** Kiểm tra tình trạng và trạng thái bản sao sách; ném lỗi HTTP 409 nếu bản sao không đủ điều kiện cho mượn. */
function assertCopyBorrowable(copy: { status?: string | null; condition?: string | null }) {
  const assessment = assessCopyBorrowability(copy);
  if (assessment.blocked) {
    throw new HttpError(409, assessment.reason || 'Bản sao không đủ điều kiện mượn');
  }
}


/** Tìm bản sao sách theo mã vạch và trả về kèm thông tin đầu sách tương ứng, hoặc trả về null nếu không tìm thấy. */
async function getOrCreateBookAndCopy(repo: BorrowRepository, barcode: string, isbn?: string) {
  const existingCopy = await findCopyByBarcode(repo, barcode);
  if (existingCopy) return { book: existingCopy.book || await repo.getBookById(existingCopy.bookId), copy: existingCopy };
  return null;
}

// POST /slip/lookup (đã đóng alias /staff/slip/lookup của Mobile)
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

// POST /slip/confirm (đã đóng alias /staff/slip/confirm của Mobile)
router.post('/slip/confirm', requireDynamicPermission('borrows', 'create'), async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      patron_id: z.string().min(1),
      items: z.array(z.object({
        barcode: z.string().min(1),
        isbn: z.string().optional(),
        book_id: z.string().uuid(),
        copy_id: z.string().uuid(),
      })).min(1),
      note: z.string().nullable().optional(),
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

    const copyIdsToLoad = body.items.map(item => item.copy_id);
    const bookIdsToLoad = body.items.map(item => item.book_id);

    const [allCopies, allBooks] = await Promise.all([
      repo.copies.find({ where: { id: In(copyIdsToLoad) } }),
      repo.books.find({ where: { id: In(bookIdsToLoad) } }),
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
    if (activeCount + bookIds.length > limits.maxBorrowBooks) throw new HttpError(409, `Qua gioi han muon sach (toi da ${limits.maxBorrowBooks} cuon)`);
    if (bookIds.length > limits.maxBorrowBooksPerSlip) throw new HttpError(409, `Moi phieu muon toi da ${limits.maxBorrowBooksPerSlip} cuon`);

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

// POST /slip/create (đã đóng alias /staff/slip/create của Mobile)
router.post('/slip/create', requireDynamicPermission('borrows', 'create'), async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      patron_id: z.string().min(1),
      items: z.array(z.object({
        barcode: z.string().min(1),
        isbn: z.string().optional(),
      })).min(1),
      note: z.string().nullable().optional(),
    }).parse(req.body);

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
          const result = await getOrCreateBookAndCopy(repo, barcode, lookupIsbn);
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
    if (activeCount + bookIds.length > limits.maxBorrowBooks) throw new HttpError(409, `Qua gioi han muon sach (toi da ${limits.maxBorrowBooks} cuon)`);
    if (bookIds.length > limits.maxBorrowBooksPerSlip) throw new HttpError(409, `Moi phieu muon toi da ${limits.maxBorrowBooksPerSlip} cuon`);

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

// POST /return (đã đóng alias /staff-return của Mobile)
router.post('/return', requireDynamicPermission('borrows', 'update'), async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      barcode: z.string().min(1),
      note: z.string().nullable().optional(),
      condition: z.enum(CONDITION_CODES).optional(),
      is_paid_immediately: z.boolean().optional(),
      payment_method: z.enum(['cash', 'qr_code']).optional(),
      is_proxy_return: z.boolean().optional(),
      proxy_returner_info: z.string().max(200).nullable().optional(),
      patron_outside: z.boolean().optional(),
    }).parse(req.body);
    const record = await new ReturnService().returnByBarcode(
      body.barcode,
      req.user?.id,
      req.user?.email,
      body.note,
      body.condition,
      {
        isPaidImmediately: body.is_paid_immediately,
        paymentMethod: body.payment_method,
      },
      {
        isProxyReturn: body.is_proxy_return,
        proxyReturnerInfo: body.proxy_returner_info,
        patronOutside: body.patron_outside,
      },
    );
    res.json({ status: 'success', message: 'Trả sách thành công', record });
  } catch (error) {
    next(error);
  }
});

/* [DISABLED - Mobile Staff only] Đóng route trả sách theo patron của Mobile
// POST /staff-return/by-patron
router.post(['/return/by-patron', '/staff-return/by-patron'], requireDynamicPermission('borrows', 'update'), async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      student_code: z.string().min(1),
      barcode_or_isbn: z.string().min(1),
      note: z.string().nullable().optional(),
      condition: z.enum(CONDITION_CODES).optional(),
      is_paid_immediately: z.boolean().optional(),
      payment_method: z.enum(['cash', 'qr_code']).optional(),
    }).parse(req.body);
    const record = await new ReturnService().returnByPatron(
      body.student_code,
      body.barcode_or_isbn,
      req.user?.id,
      req.user?.email,
      body.note,
      body.condition,
      { isPaidImmediately: body.is_paid_immediately, paymentMethod: body.payment_method },
    );
    res.json({ status: 'success', message: 'Trả sách thành công', record });
  } catch (error) {
    next(error);
  }
});
*/

// POST /return/record/:record_id (đã đóng alias /staff-return/record/:record_id của Mobile)
router.post('/return/record/:record_id', requireDynamicPermission('borrows', 'update'), async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      note: z.string().nullable().optional(),
      condition: z.enum(CONDITION_CODES).optional(),
      is_paid_immediately: z.boolean().optional(),
      payment_method: z.enum(['cash', 'qr_code']).optional(),
      is_proxy_return: z.boolean().optional(),
      proxy_returner_info: z.string().max(200).nullable().optional(),
      patron_outside: z.boolean().optional(),
    }).parse(req.body);
    const record = await new ReturnService().returnById(
      req.params.record_id,
      req.user?.id,
      req.user?.email,
      body.note,
      body.condition,
      {
        isPaidImmediately: body.is_paid_immediately,
        paymentMethod: body.payment_method,
      },
      {
        isProxyReturn: body.is_proxy_return,
        proxyReturnerInfo: body.proxy_returner_info,
        patronOutside: body.patron_outside,
      },
    );
    res.json({ status: 'success', message: 'Trả sách thành công', record });
  } catch (error) {
    next(error);
  }
});

// GET /barcode/:barcode
router.get('/barcode/:barcode', requireDynamicPermission('borrows', 'read'), async (req, res, next) => {
  try {
    const repo = new BorrowRepository();
    const copy = await findCopyByBarcode(repo, sanitizeBarcode(req.params.barcode));
    if (!copy) throw new HttpError(404, `Khong tim thay ban sao voi ma vach ${req.params.barcode}`);
    const record = await repo.getActiveBorrowByCopy(copy.id);
    if (!record) throw new HttpError(404, 'Bản sao nay hien khong duoc muon');
    res.json(serializeBorrowRecord(record));
  } catch (error) {
    next(error);
  }
});

// GET /slips — Danh sách tất cả phiếu mượn kèm tab đếm theo trạng thái & tìm kiếm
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

    const items = filtered.slice(query.skip, query.skip + query.limit);
    res.json({ items, total: filtered.length, counts });
  } catch (error) {
    next(error);
  }
});

// GET /slips/:id — Chi tiết một phiếu mượn và danh sách sách mượn bên trong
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

// GET /active-borrowers
router.get(['/active-borrowers', '/staff/active-borrowers'], requireDynamicPermission('borrows', 'read'), async (_req, res, next) => {
  try {
    const repo = new BorrowRepository();
    const records = await repo.getAllActiveBorrows();
    const grouped = new Map<string, typeof records>();
    records.forEach((record) => grouped.set(record.patronId, [...(grouped.get(record.patronId) || []), record]));

    const patronIds = Array.from(grouped.keys());
    const patronMap = await lookupPatronsByIds(patronIds);

    const now = Date.now();
    const items = [];
    for (const [patronId, patronRecords] of grouped.entries()) {
      const patron = patronMap.get(patronId) || null;
      const summary = patron ? patronSummary(patron) : { id: patronId, full_name: null, student_code: patronId, email: null, card_number: null, current_status: null };
      items.push({
        patron: summary,
        total_borrowed: patronRecords.length,
        overdue_count: patronRecords.filter((record) => record.dueAt.getTime() < now).length,
        latest_borrow_at: new Date(Math.max(...patronRecords.map((record) => record.borrowAt.getTime()))),
        nearest_due_at: new Date(Math.min(...patronRecords.map((record) => record.dueAt.getTime()))),
      });
    }
    items.sort((a, b) => b.overdue_count - a.overdue_count || a.nearest_due_at.getTime() - b.nearest_due_at.getTime() || a.patron.student_code.localeCompare(b.patron.student_code));
    res.json({ items, total: items.length });
  } catch (error) {
    next(error);
  }
});

// GET /active
router.get('/active', requireDynamicPermission('borrows', 'read'), async (req, res, next) => {
  try {
    const records = await new BorrowRepository().getAllActiveBorrows();
    res.json(records.map(serializeBorrowRecord));
  } catch (error) {
    next(error);
  }
});

// GET /patrons/:student_code/active
router.get(['/patrons/:student_code/active', '/staff/patrons/:student_code/active'], requireDynamicPermission('borrows', 'read'), async (req, res, next) => {
  try {
    const raw = await lookupPatronByStudentCode(req.params.student_code);
    const status = raw.current_status || raw.currentStatus;
    if (status && ['blocked', 'expelled', 'expired'].includes(status)) {
      throw new HttpError(403, 'Thẻ độc giả đã bị khóa/hết hạn. Vui lòng liên hệ thư viện.');
    }
    const patron = patronSummary(raw);
    const accessStatus = await getPatronRawAccessStatus(patron.id);
    const repo = new BorrowRepository();
    const records = await repo.getActiveBorrowsByPatron(patron.id);
    const now = Date.now();
    res.json({
      patron,
      inside: accessStatus.inside,
      records: records.map(serializeBorrowRecord),
      total: records.length,
      overdue_count: records.filter((record) => record.dueAt.getTime() < now).length,
    });
  } catch (error) {
    next(error);
  }
});

// GET /patrons/:student_code/history
router.get('/patrons/:student_code/history', requireDynamicPermission('borrows', 'read'), async (req, res, next) => {
  try {
    const raw = await lookupPatronByStudentCode(req.params.student_code);
    const status = raw.current_status || raw.currentStatus;
    if (status && ['blocked', 'expelled', 'expired'].includes(status)) {
      throw new HttpError(403, 'Thẻ độc giả đã bị khóa/hết hạn. Vui lòng liên hệ thư viện.');
    }
    const patron = patronSummary(raw);
    const records = await new BorrowRepository().getBorrowsByPatron(patron.id, req.query.status_filter as string | undefined);
    res.json(records.map(serializeBorrowRecord));
  } catch (error) {
    next(error);
  }
});

// GET /patrons/id/:patron_id/history
router.get('/patrons/id/:patron_id/history', requireDynamicPermission('borrows', 'read'), async (req, res, next) => {
  try {
    const records = await new BorrowRepository().getBorrowsByPatron(req.params.patron_id, req.query.status_filter as string | undefined);
    res.json(records.map(serializeBorrowRecord));
  } catch (error) {
    next(error);
  }
});

// GET /stats
router.get('/stats', requireDynamicPermission('stats', 'read'), async (req, res, next) => {
  try {
    res.json(await new BorrowRepository().getStats());
  } catch (error) {
    next(error);
  }
});

// GET /stats/finance
router.get('/stats/finance', requireDynamicPermission('stats', 'read'), async (req, res, next) => {
  try {
    const rawMonths = req.query.months ? Number(req.query.months) : 6;
    const months = Math.min(Math.max(isNaN(rawMonths) ? 6 : rawMonths, 1), 24);
    res.json(await new BorrowRepository().getFinanceStats(months));
  } catch (error) {
    next(error);
  }
});

// GET /stats/inventory
router.get('/stats/inventory', requireDynamicPermission('stats', 'read'), async (req, res, next) => {
  try {
    res.json(await new BorrowRepository().getInventoryStats());
  } catch (error) {
    next(error);
  }
});

// GET /stats/report?from=&to=
router.get('/stats/report', requireDynamicPermission('stats', 'read'), async (req, res, next) => {
  try {
    const from = typeof req.query.from === 'string' && req.query.from ? new Date(req.query.from) : undefined;
    const to = typeof req.query.to === 'string' && req.query.to ? new Date(req.query.to) : undefined;
    const validFrom = from && !Number.isNaN(from.getTime()) ? from : undefined;
    const validTo = to && !Number.isNaN(to.getTime()) ? to : undefined;
    res.json(await new BorrowRepository().getReportStats(validFrom, validTo));
  } catch (error) {
    next(error);
  }
});

// GET /stats/condition-distribution — copy counts by condition and status
router.get('/stats/condition-distribution', requireDynamicPermission('stats', 'read'), async (req, res, next) => {
  try {
    res.json(await new BorrowRepository().getConditionDistribution());
  } catch (error) {
    next(error);
  }
});

// GET /stats/condition-attention — copies needing repair/disposal review
router.get('/stats/condition-attention', requireDynamicPermission('stats', 'read'), async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
    const { summary, items } = await new BorrowRepository().getConditionAttention(limit);
    res.json({
      summary,
      items: items.map(({ copy, book, recommendation }) => ({
        copy_id: copy.id,
        barcode: copy.barcode,
        condition: copy.condition,
        status: copy.status,
        shelf_location: copy.shelfLocation,
        book: book ? { id: book.id, title: book.title, isbn: book.isbn } : null,
        recommendation,
      })),
    });
  } catch (error) {
    next(error);
  }
});

export default router;
