import { Router } from 'express';
import { z } from 'zod';
import { AuthRequest, requireDynamicPermission } from '../../middlewares/auth';
import { HttpError } from '../../../../shared/error-handler';
import { BorrowRepository } from '../../repositories/BorrowRepository';
import { serializeBorrowRecord } from '../../services/serializers';
import { ReturnService } from '../../services/ReturnService';
import { CONDITION_CODES } from '../../constants/copy';
import { findCopyByBarcode, sanitizeBarcode } from '../../utils/barcode';
import { assertOperatorInsideLibrary } from '../../utils/operatorPresence';

const router = Router();

// POST /return (đã đóng alias /staff-return của Mobile)
router.post('/return', requireDynamicPermission('borrows', 'update'), async (req: AuthRequest, res, next) => {
  try {
    await assertOperatorInsideLibrary(req);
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

// POST /return/record/:record_id (đã đóng alias /staff-return/record/:record_id của Mobile)
router.post('/return/record/:record_id', requireDynamicPermission('borrows', 'update'), async (req: AuthRequest, res, next) => {
  try {
    await assertOperatorInsideLibrary(req);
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

export default router;
