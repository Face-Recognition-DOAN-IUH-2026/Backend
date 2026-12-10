import { Router, Request, Response, NextFunction } from 'express';
import { auth, requireDynamicPermission } from '../middlewares/auth';
import { PriceValuationService } from '../services/PriceValuationService';
import { HttpError } from '../../../shared/error-handler';

/** Tạo router định giá thủ công cho đầu sách chưa có giá bìa (BLF-FEE-01). */
export function createBookPriceRouter(
  service: PriceValuationService = new PriceValuationService(),
): Router {
  const router = Router();

  router.post(
    '/:bookId/price/value',
    auth,
    requireDynamicPermission('books', 'update'),
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const numericValue = Number(req.body?.value);
        if (!Number.isFinite(numericValue) || numericValue <= 0) {
          throw new HttpError(400, 'Giá trị phải lớn hơn 0');
        }

        const staffId = (req as any).user?.id || '';
        const result = await service.valueBookPrice(
          req.params.bookId,
          numericValue,
          Boolean(req.body?.updateCoverPrice),
          staffId,
        );
        res.json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}

export default createBookPriceRouter;
