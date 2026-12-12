import { Router } from 'express';
import { z, ZodError } from 'zod';
import { accessService } from '../services/AccessService';
import { createAuth, requireRole, requireDynamicPermission } from '../../../shared/auth';
import { config } from '../config';

const auth = createAuth({
  jwtSecret: config.jwtSecret,
  jwtAudience: config.jwtAudience,
  jwtIssuer: config.jwtIssuer,
});
import { realtimeHub } from '../realtime/RealtimeHub';
import type { AuthRequest } from '../../../shared/auth/types';
import type { Response, NextFunction } from 'express';

if (process.env.NODE_ENV === 'production' && !process.env.INTERNAL_API_KEY) {
  throw new Error('INTERNAL_API_KEY must be set in production');
}

const staffRoleCheck = requireRole(['admin', 'staff']);

// Device/service-facing guard: X-Internal-Key OR admin/staff JWT (cookie or header).
/** Middleware xác thực request nội bộ qua header X-Internal-Key hoặc JWT của admin/nhân viên thư viện. */
function requireInternalKeyOrStaff(req: AuthRequest, res: Response, next: NextFunction) {
  const expected = process.env.INTERNAL_API_KEY;
  const provided = req.headers['x-internal-key'];
  if (expected && typeof provided === 'string' && provided === expected) {
    return next();
  }
  auth(req, res, () => {
    staffRoleCheck(req, res, next);
  });
}

const router = Router();

router.get('/events', requireInternalKeyOrStaff, (_req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  realtimeHub.addSseClient(res);
});

router.get('/recent', requireInternalKeyOrStaff, async (req, res, next) => {
  try {
    res.json(await accessService.getRecent(Number(req.query.limit || 20)));
  } catch (error) {
    next(error);
  }
});

router.get('/logs', auth, requireRole(['admin', 'staff']), async (req, res, next) => {
  try {
    res.json(await accessService.getLogs({
      patronId: req.query.patron_id as string | undefined,
      dateFrom: (req.query.date_from ?? req.query.dateFrom) as string | undefined,
      dateTo: (req.query.date_to ?? req.query.dateTo) as string | undefined,
      limit: Number(req.query.limit || 200),
    }));
  } catch (error) {
    next(error);
  }
});

router.get('/active', auth, requireRole(['admin', 'staff']), async (_req, res, next) => {
  try {
    res.json(await accessService.getActive());
  } catch (error) {
    next(error);
  }
});

router.get('/frequency', auth, requireRole(['admin', 'staff']), async (req, res, next) => {
  try {
    res.json(await accessService.getFrequency({
      days: Number(req.query.days || 7),
      dateFrom: (req.query.date_from ?? req.query.dateFrom) as string | undefined,
      dateTo: (req.query.date_to ?? req.query.dateTo) as string | undefined,
    }));
  } catch (error) {
    next(error);
  }
});

router.get('/stats', auth, requireDynamicPermission('stats', 'read'), async (_req, res, next) => {
  try {
    res.json(await accessService.getStats());
  } catch (error) {
    next(error);
  }
});

router.get('/stats/recognition', auth, requireDynamicPermission('stats', 'read'), async (req, res, next) => {
  try {
    const days = req.query.days ? Number(req.query.days) : 30;
    res.json(await accessService.getRecognitionStats(days));
  } catch (error) {
    next(error);
  }
});

router.get('/stats/hourly', auth, requireDynamicPermission('stats', 'read'), async (req, res, next) => {
  try {
    const date = req.query.date as string | undefined;
    res.json(await accessService.getHourlyStats(date));
  } catch (error) {
    next(error);
  }
});

router.post('/test-broadcast', auth, requireRole(['admin', 'staff']), async (req, res, next) => {
  try {
    const body = z.object({
      camera_id: z.string().default('kiosk'),
      status: z.string().default('granted'),
      patron_id: z.string().optional(),
      student_code: z.string().optional(),
      full_name: z.string().optional(),
      access_type: z.enum(['entry', 'exit']).optional(),
      score: z.number().optional(),
    }).passthrough().parse(req.body || {});
    const event = await accessService.recordRecognitionEvent({ ...body, source: 'manual-test' });
    res.json({ ok: true, event });
  } catch (error) {
    next(error);
  }
});

router.post('/kiosk/presence', auth, requireRole(['admin', 'staff']), async (req, res, next) => {
  try {
    const body = z.object({
      patron_id: z.string().min(1, 'patron_id là bắt buộc'),
      student_code: z.string().min(1, 'student_code là bắt buộc'),
      device_id: z.string().min(1, 'device_id là bắt buộc'),
    }).parse(req.body || {});

    const device = await accessService.findKioskDevice(body.device_id);
    if (!device) {
      res.status(403).json({ error: 'Thiết bị Kiosk không hợp lệ' });
      return;
    }

    const result = await accessService.recordKioskPresence(body.patron_id, body.student_code, body.device_id);
    res.json(result);
  } catch (error) {
    if (error instanceof ZodError) {
      res.status(400).json({ error: error.errors.map(e => e.message).join(', ') });
      return;
    }
    console.error('[kiosk/presence] Error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/kiosk/approval-request', async (req, res, next) => {
  try {
    const body = z.object({
      device_id: z.string().min(1),
      patron_id: z.string().min(1),
      student_code: z.string().min(1),
      fail_image_url: z.string().optional(),
      isbns: z.string().optional(),
    }).parse(req.body || {});

    const device = await accessService.findKioskDevice(body.device_id);
    if (!device) {
      res.status(403).json({ error: 'Thiết bị Kiosk không hợp lệ' });
      return;
    }

    const result = await accessService.createApprovalRequest({
      kioskDeviceId: body.device_id,
      patronId: body.patron_id,
      patronStudentCode: body.student_code,
      failImageUrl: body.fail_image_url || null,
      isbns: body.isbns || null,
    });
    res.status(201).json(result);
  } catch (error) {
    if (error instanceof ZodError) {
      res.status(400).json({ error: error.errors.map(e => e.message).join(', ') });
      return;
    }
    next(error);
  }
});

router.get('/kiosk/approval-requests/pending', auth, requireRole(['admin', 'staff']), async (_req, res, next) => {
  try {
    res.json(await accessService.getPendingApprovalRequests());
  } catch (error) {
    next(error);
  }
});

router.get('/kiosk/approval-requests/:code', async (req, res, next) => {
  try {
    const result = await accessService.getApprovalRequest(req.params.code);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.post('/kiosk/approval-requests/:code/approve', auth, requireRole(['admin', 'staff']), async (req, res, next) => {
  try {
    const body = z.object({ approved_by: z.string().min(1) }).parse(req.body || {});
    const result = await accessService.approveRequest(req.params.code, body.approved_by);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.post('/kiosk/approval-requests/:code/reject', auth, requireRole(['admin', 'staff']), async (req, res, next) => {
  try {
    const body = z.object({ approved_by: z.string().min(1), reason: z.string().optional() }).parse(req.body || {});
    const result = await accessService.rejectRequest(req.params.code, body.approved_by, body.reason);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.post('/force-exit', auth, requireRole(['admin', 'staff']), async (req, res, next) => {
  try {
    const body = z.object({
      patron_id: z.string(),
    }).parse(req.body || {});
    await accessService.setStatus(body.patron_id, 'outside', 'manual_override');
    res.json({ ok: true, message: 'Đã đánh dấu độc giả đã ra khỏi thư viện' });
  } catch (error) {
    next(error);
  }
});

router.post('/patrons/:id/confirm-entry', requireInternalKeyOrStaff, async (req, res, next) => {
  try {
    const result = await accessService.confirmEntry(req.params.id);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.post('/patrons/:id/revert-pending', requireInternalKeyOrStaff, async (req, res, next) => {
  try {
    const result = await accessService.revertPending(req.params.id);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

export default router;
