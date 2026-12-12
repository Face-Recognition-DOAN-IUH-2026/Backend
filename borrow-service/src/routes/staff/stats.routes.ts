import { Router } from 'express';
import { requireDynamicPermission } from '../../middlewares/auth';
import { BorrowRepository } from '../../repositories/BorrowRepository';

const router = Router();

// GET /stats
router.get('/stats', requireDynamicPermission('stats', 'read'), async (_req, res, next) => {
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
router.get('/stats/inventory', requireDynamicPermission('stats', 'read'), async (_req, res, next) => {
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
router.get('/stats/condition-distribution', requireDynamicPermission('stats', 'read'), async (_req, res, next) => {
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
