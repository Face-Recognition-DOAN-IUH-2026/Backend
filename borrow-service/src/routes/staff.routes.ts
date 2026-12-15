import { Router } from 'express';
import { AuthRequest, auth, requireDynamicPermission } from '../middlewares/auth';
import { HttpError } from '../../../shared/error-handler';
import { BorrowRepository } from '../repositories/BorrowRepository';
import { getPatronAccessStatus, getPatronRawAccessStatus } from '../clients/AccessServiceClient';
import { config } from '../config';
import { lookupPatronByStudentCode, lookupPatronsByIds } from '../clients/UserServiceClient';
import { serializeBorrowRecord } from '../services/serializers';
import { borrowTrustService } from '../services/BorrowTrustService';
import { patronSummary } from '../utils/patron';
import slipsRouter from './staff/slips.routes';
import returnRouter from './staff/return.routes';
import statsRouter from './staff/stats.routes';

const router = Router();
router.use(auth);

router.use(slipsRouter);
router.use(returnRouter);
router.use(statsRouter);

// GET /my-presence (và alias /staff/my-presence) — kiểm tra sớm trạng thái ở trong thư viện của chính Staff/Admin
router.get(['/my-presence', '/staff/my-presence'], auth, async (req: AuthRequest, res, next) => {
  try {
    const operatorId = req.user?.id;
    if (!operatorId) throw new HttpError(401, 'Không xác định được người dùng.');
    const status = await getPatronAccessStatus(operatorId);
    res.json({
      inside: status.inside,
      is_expired: status.isExpired,
      last_entry_at: status.lastEntryAt,
      max_entry_hours: config.maxEntryHours,
      message: status.inside
        ? 'Bạn đã xác nhận có mặt trong thư viện.'
        : status.isExpired
          ? `Phiên vào thư viện của bạn đã hết hạn (${config.maxEntryHours}h). Vui lòng quét khuôn mặt lại tại cổng vào.`
          : 'Bạn phải có mặt trong thư viện (quét khuôn mặt tại cổng vào) mới có thể thực hiện mượn/trả sách.',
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
router.get('/active', requireDynamicPermission('borrows', 'read'), async (_req, res, next) => {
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
    const [records, trustAssessment] = await Promise.all([
      repo.getActiveBorrowsByPatron(patron.id),
      borrowTrustService.assessPatron(patron.id).catch(() => null),
    ]);
    const now = Date.now();
    res.json({
      patron,
      inside: accessStatus.inside,
      records: records.map(serializeBorrowRecord),
      total: records.length,
      overdue_count: records.filter((record) => record.dueAt.getTime() < now).length,
      ...(trustAssessment ? { trust_assessment: trustAssessment } : {}),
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

// GET /patrons/id/:patron_id/trust
router.get('/patrons/id/:patron_id/trust', requireDynamicPermission('borrows', 'read'), async (req, res, next) => {
  try {
    const assessment = await borrowTrustService.assessPatron(req.params.patron_id);
    res.json(assessment);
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

export default router;
