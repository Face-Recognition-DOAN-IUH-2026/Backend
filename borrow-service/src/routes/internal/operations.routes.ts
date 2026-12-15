import { Router, Request, Response } from 'express';
import { AppDataSource } from '../../data-source';
import { BorrowRecord } from '../../entities/BorrowRecord';
import { BorrowRepository } from '../../repositories/BorrowRepository';
import { publishEvent } from '../../utils/eventPublisher';
import { finalizeReturnFees } from '../../services/returnFinalizer';
import { publishFineIncurred } from '../../utils/fineEvents';
import { configService } from '../../services/ConfigService';
import { borrowTrustService } from '../../services/BorrowTrustService';
import { DEFAULT_CONDITION, assessCopyBorrowability, markCopyAsBorrowed } from '../../constants/copy';

const router = Router();
const records = () => AppDataSource.getRepository(BorrowRecord);

router.post('/return', async (req: Request, res: Response) => {
  const { barcode } = req.body;
  try {
    if (!barcode) {
      res.status(400).json({ success: false, detail: 'barcode is required' });
      return;
    }

    const paymentMethodRaw = req.body?.payment_method;
    if (paymentMethodRaw !== undefined && paymentMethodRaw !== 'cash' && paymentMethodRaw !== 'qr_code') {
      res.status(400).json({ success: false, detail: 'payment_method không hợp lệ (cash|qr_code)' });
      return;
    }
    const paymentOptions = {
      isPaidImmediately: req.body?.is_paid_immediately,
      paymentMethod: paymentMethodRaw,
    };

    const repo = new BorrowRepository();

    const result = await AppDataSource.transaction(async (manager) => {
      const record = await manager.findOne(BorrowRecord, {
        where: { copy: { barcode } as any, status: 'borrowed' as any },
        relations: { book: true, copy: true },
      });

      if (!record) {
        throw new Error('NOT_FOUND');
      }

      const now = new Date();
      record.returnAt = now;
      record.status = 'returned';
      record.returnCondition = DEFAULT_CONDITION;

      const fineConfig = await configService.getFineConfig();
      finalizeReturnFees(record, paymentOptions, fineConfig);

      await manager.save(record);

      if (record.copy) {
        await repo.applyReturnToCopy(record.copy, DEFAULT_CONDITION, record, null, manager);
      }

      return record;
    });

    if (result === null) {
      res.status(404).json({ success: false, detail: 'Không tìm thấy phiếu mượn với barcode này hoặc sách đã được trả.' });
      return;
    }

    publishEvent('book.returned', {
      bookId: result.bookId,
      title: result.book?.title,
      patronId: result.patronId,
      barcode,
      fineAmount: result.fineAmount || 0,
      damageFee: result.damageFee || 0,
      total: (Number(result.fineAmount) || 0) + (Number(result.damageFee) || 0),
    });

    publishFineIncurred(result);

    const totalDue = (Number(result.fineAmount) || 0) + (Number(result.damageFee) || 0);
    res.json({
      success: true,
      message: totalDue > 0 ? `Trả sách thành công. Phí phạt: ${totalDue.toLocaleString('vi-VN')}d` : 'Trả sách thành công',
      data: {
        record_id: result.id,
        book_title: result.book?.title,
        patron_id: result.patronId,
        returned_at: result.returnAt,
        fine_amount: result.fineAmount,
        damage_fee: result.damageFee,
        total_due: totalDue,
        fine_paid: result.finePaid,
        payment_method: result.paymentMethod,
        payment_ref: result.paymentRef,
        paid_at: result.paidAt,
      },
    });
  } catch (error: any) {
    if (error?.message === 'NOT_FOUND') {
      res.status(404).json({ success: false, detail: 'Không tìm thấy phiếu mượn với barcode này hoặc sách đã được trả.' });
      return;
    }
    console.error('Error returning book:', error);
    res.status(500).json({ success: false, detail: 'Internal server error' });
  }
});

router.post('/renew', async (req: Request, res: Response) => {
  const { recordId } = req.body;
  try {
    if (!recordId) {
      res.status(400).json({ success: false, detail: 'recordId is required' });
      return;
    }

    const record = await records().findOne({
      where: { id: recordId, status: 'borrowed' as any },
      relations: { book: true },
    });

    if (!record) {
      res.status(404).json({ success: false, detail: 'Khong tim thay phieu muon hoac sach da duoc tra.' });
      return;
    }

    const limits = await configService.getBorrowLimits();
    if (record.renewalCount >= limits.maxRenewals) {
      res.status(409).json({ success: false, detail: `Da dat gioi han gia han toi da ${limits.maxRenewals} lan` });
      return;
    }

    const currentDue = new Date(record.dueAt);
    const now = new Date();
    if (currentDue <= now) {
      res.status(400).json({ success: false, detail: 'Phiếu mượn đã quá hạn, không thể gia hạn.' });
      return;
    }

    const newDue = new Date(currentDue);
    newDue.setDate(newDue.getDate() + limits.maxBorrowDays);
    record.dueAt = newDue;
    record.renewalCount = (record.renewalCount || 0) + 1;
    await records().save(record);

    res.json({
      success: true,
      message: `Gia hạn thành công (${record.renewalCount}/${limits.maxRenewals})`,
      data: {
        record_id: record.id,
        book_title: record.book?.title,
        patron_id: record.patronId,
        old_due_at: currentDue.toISOString(),
        new_due_at: record.dueAt.toISOString(),
        renewal_count: record.renewalCount,
        max_renewals: limits.maxRenewals,
      },
    });
  } catch (error) {
    console.error('Error renewing borrow:', error);
    res.status(500).json({ success: false, detail: 'Internal server error' });
  }
});

router.post('/create', async (req: Request, res: Response) => {
  try {
    const { patronId, bookCopies } = req.body;

    if (!patronId || !bookCopies || !Array.isArray(bookCopies) || bookCopies.length === 0) {
      res.status(400).json({ success: false, detail: 'patronId and bookCopies are required' });
      return;
    }

    const repo = new BorrowRepository();
    const requestedCopyIds = bookCopies.map((item: any) => item.bookCopyId).filter(Boolean);

    // Batch-fetch all copies in one query (was N individual queries)
    const copyMap = await repo.getCopiesByIds(requestedCopyIds);

    // Batch-fetch active borrows once (was N queries inside loop)
    const activeBorrows = await repo.getActiveBorrowsByPatron(patronId);
    const activeBookIds = new Set(activeBorrows.map(r => r.bookId));

    const bookIds: string[] = [];
    const copyIds: (string | null)[] = [];
    const shelfLocations: (string | null)[] = [];

    for (const item of bookCopies) {
      const copyId = item.bookCopyId;
      if (!copyId) continue;

      const copy = copyMap.get(copyId);
      if (!copy) {
        res.status(404).json({ success: false, detail: `Book copy ${copyId} not found` });
        return;
      }
      if (!copy.isAvailable) {
        res.status(409).json({ success: false, detail: `Book copy ${copyId} is already borrowed` });
        return;
      }

      const borrowability = assessCopyBorrowability(copy);
      if (borrowability.blocked) {
        res.status(409).json({ success: false, detail: borrowability.reason || `Book copy ${copyId} cannot be borrowed` });
        return;
      }

      const book = copy.book;
      if (!book) {
        res.status(404).json({ success: false, detail: 'Book not found for copy' });
        return;
      }

      if (activeBookIds.has(book.id)) {
        res.status(409).json({ success: false, detail: `Book "${book.title}" is already borrowed by this patron` });
        return;
      }

      bookIds.push(book.id);
      copyIds.push(copy.id);
      shelfLocations.push(copy.shelfLocation || book.shelfLocation);
    }

    const overdue = await repo.getOverdueBorrows(patronId);
    if (overdue.length) {
      res.status(409).json({ success: false, detail: 'Patron has overdue borrows. Return them first.' });
      return;
    }

    if (await repo.hasUnpaidFinesForPatron(patronId)) {
      res.status(409).json({ success: false, detail: 'Patron has unpaid fines or damage fees. Please pay before borrowing.' });
      return;
    }

    const activeCount = await repo.countActiveBorrows(patronId);
    const [limits, trustAssessment] = await Promise.all([
      configService.getBorrowLimits(),
      borrowTrustService.assessPatron(patronId).catch(() => null),
    ]);
    const effectiveMaxBooks = trustAssessment ? trustAssessment.recommended_max_books : limits.maxBorrowBooks;
    if (activeCount + bookIds.length > effectiveMaxBooks) {
      res.status(409).json({
        success: false,
        detail:
          trustAssessment && effectiveMaxBooks < limits.maxBorrowBooks
            ? `Trust score (${trustAssessment.trust_score}/100) limits max concurrent borrows to ${effectiveMaxBooks}`
            : `Exceeds max borrow limit (${limits.maxBorrowBooks})`,
      });
      return;
    }

    // Mark copies as unavailable (use cached copies, no re-fetch)
    for (const copyId of copyIds) {
      if (copyId) {
        const copy = copyMap.get(copyId);
        if (copy) {
          markCopyAsBorrowed(copy);
          await repo.setCopyAvailable(copy, false);
        }
      }
    }

    const { slip, records: createdRecords } = await repo.createSlip(patronId, bookIds, copyIds, shelfLocations);

    // Enrich response using cached data (was N individual book+copy queries)
    for (let i = 0; i < createdRecords.length; i += 1) {
      const copy = copyIds[i] ? copyMap.get(copyIds[i]!) : null;
      createdRecords[i].book = (await repo.getBookById(bookIds[i]))!;
      createdRecords[i].copy = copy || null;
    }

    for (const record of createdRecords) {
      publishEvent('book.borrowed', {
        bookId: record.bookId,
        title: record.book?.title,
        patronId: record.patronId,
        borrowRecordId: record.id,
        dueAt: record.dueAt,
      });
    }

    res.json({
      success: true,
      slip,
      records: createdRecords,
    });
  } catch (error: any) {
    console.error('Error creating borrow slip:', error);
    if (error.statusCode) {
      res.status(error.statusCode).json({ success: false, detail: error.message });
    } else {
      res.status(500).json({ success: false, detail: 'Internal server error' });
    }
  }
});

export default router;
