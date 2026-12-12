import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { scheduleService } from '../services/ScheduleService';
import { createAuth, requireRole, requireDynamicPermission } from '../../../shared/auth';
import type { AuthRequest } from '../../../shared/auth/types';
import { config } from '../config';

const auth = createAuth({
  jwtSecret: config.jwtSecret,
  jwtAudience: config.jwtAudience,
  jwtIssuer: config.jwtIssuer,
});

const router = Router();
router.use(auth);

const asyncHandler = (
  fn: (req: AuthRequest, res: Response, next: NextFunction) => Promise<void>,
) => (req: AuthRequest, res: Response, next: NextFunction) => {
  fn(req, res, next).catch(next);
};

const idParam = z.object({ id: z.string().uuid() });
const latLngSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
}).partial();
const zoneSchema = z.object({
  floor: z.number().int(),
  zoneName: z.string().min(1),
  description: z.string().nullable().optional(),
  isActive: z.boolean().optional(),
});
const shiftSchema = z.object({
  name: z.string().min(1),
  startTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  endTime: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  minStaff: z.number().int().min(1).optional(),
  maxStaff: z.number().int().min(1).nullable().optional(),
  isActive: z.boolean().optional(),
});
const templateSchema = z.object({
  name: z.string().min(1),
  dayOfWeek: z.number().int().min(0).max(6),
  shiftId: z.string().uuid(),
  zoneId: z.string().uuid(),
  staffId: z.string().uuid(),
  isActive: z.boolean().optional(),
  validFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  validTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
const assignmentSchema = z.object({
  staffId: z.string().uuid(),
  shiftId: z.string().uuid(),
  zoneId: z.string().uuid(),
  workDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  note: z.string().nullable().optional(),
  status: z.string().optional(),
});
const assignmentPatchSchema = assignmentSchema.partial();
const rangeSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

router.get('/health', asyncHandler(async (_req, res) => {
  res.json(await scheduleService.health());
}));

router.get('/staff-options', requireDynamicPermission('schedules', 'read'), asyncHandler(async (req, res) => {
  const ids = typeof req.query.ids === 'string'
    ? req.query.ids.split(',').map((id) => id.trim()).filter(Boolean)
    : undefined;
  res.json(await scheduleService.listStaff(ids));
}));

router.get('/zones', requireDynamicPermission('schedules', 'read'), asyncHandler(async (_req, res) => {
  res.json(await scheduleService.listZones());
}));
router.post('/zones', requireDynamicPermission('schedules', 'create'), asyncHandler(async (req, res) => {
  const body = zoneSchema.parse(req.body);
  res.status(201).json(await scheduleService.createZone(req.user!.userId, body));
}));
router.put('/zones/:id', requireDynamicPermission('schedules', 'update'), asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await scheduleService.updateZone(req.user!.userId, id, zoneSchema.partial().parse(req.body)));
}));
router.delete('/zones/:id', requireDynamicPermission('schedules', 'delete'), asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await scheduleService.deleteZone(req.user!.userId, id));
}));

router.get('/shifts', requireDynamicPermission('schedules', 'read'), asyncHandler(async (_req, res) => {
  res.json(await scheduleService.listShifts());
}));
router.post('/shifts', requireDynamicPermission('schedules', 'create'), asyncHandler(async (req, res) => {
  res.status(201).json(await scheduleService.createShift(req.user!.userId, shiftSchema.parse(req.body)));
}));
router.put('/shifts/:id', requireDynamicPermission('schedules', 'update'), asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await scheduleService.updateShift(req.user!.userId, id, shiftSchema.partial().parse(req.body)));
}));
router.delete('/shifts/:id', requireDynamicPermission('schedules', 'delete'), asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await scheduleService.deleteShift(req.user!.userId, id));
}));

router.get('/templates', requireDynamicPermission('schedules', 'read'), asyncHandler(async (_req, res) => {
  res.json(await scheduleService.listTemplates());
}));
router.post('/templates', requireDynamicPermission('schedules', 'create'), asyncHandler(async (req, res) => {
  res.status(201).json(await scheduleService.createTemplate(req.user!.userId, templateSchema.parse(req.body)));
}));
router.put('/templates/:id', requireDynamicPermission('schedules', 'update'), asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await scheduleService.updateTemplate(req.user!.userId, id, templateSchema.partial().parse(req.body)));
}));
router.delete('/templates/:id', requireDynamicPermission('schedules', 'delete'), asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await scheduleService.deleteTemplate(req.user!.userId, id));
}));
router.get('/assignments', requireDynamicPermission('schedules', 'read'), asyncHandler(async (req, res) => {
  res.json(await scheduleService.listAssignments({
    from: req.query.from as string | undefined,
    to: req.query.to as string | undefined,
    staffId: req.query.staff_id as string | undefined,
    zoneId: req.query.zone_id as string | undefined,
    shiftId: req.query.shift_id as string | undefined,
    status: req.query.status as string | undefined,
    page: req.query.page ? parseInt(req.query.page as string, 10) : undefined,
    limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
  }));
}));
router.post('/assignments', requireDynamicPermission('schedules', 'create'), asyncHandler(async (req, res) => {
  const force = req.query.force === 'true';
  res.status(201).json(await scheduleService.createAssignment(req.user!.userId, assignmentSchema.parse(req.body), force));
}));
router.post('/assignments/bulk', requireDynamicPermission('schedules', 'create'), asyncHandler(async (req, res) => {
  const force = req.query.force === 'true';
  res.status(201).json(await scheduleService.createAssignmentsBulk(req.user!.userId, z.array(assignmentSchema).parse(req.body), force));
}));

router.delete('/assignments/week', requireDynamicPermission('schedules', 'delete'), asyncHandler(async (req, res) => {
  const { from, to, notify } = z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    notify: z.boolean().optional().default(false),
  }).parse(req.body);
  res.json(await scheduleService.deleteWeekAssignments(req.user!.userId, from, to, notify));
}));

router.put('/assignments/:id', requireDynamicPermission('schedules', 'update'), asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  const force = req.query.force === 'true';
  res.json(await scheduleService.updateAssignment(req.user!.userId, id, assignmentPatchSchema.parse(req.body), force));
}));
router.post('/assignments/:id/move', requireDynamicPermission('schedules', 'update'), asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await scheduleService.moveAssignment(req.user!.userId, id, assignmentPatchSchema.parse(req.body)));
}));
router.delete('/assignments/:id', requireDynamicPermission('schedules', 'delete'), asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await scheduleService.deleteAssignment(req.user!.userId, id));
}));

router.get('/me', auth, asyncHandler(async (req, res) => {
  res.json(await scheduleService.listMine(req.user!.userId, req.query.from as string | undefined, req.query.to as string | undefined));
}));
router.post('/assignments/:id/confirm', auth, asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await scheduleService.confirmAssignment(req.user!.userId, id));
}));
router.get('/assignments/:id/geofence', auth, asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await scheduleService.getAssignmentGeofence(req.user!.userId, id));
}));
router.post('/assignments/:id/check-in', auth, asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  const { lat, lng } = latLngSchema.parse({
    lat: req.body?.lat,
    lng: req.body?.lng,
  });
  res.json(await scheduleService.checkIn(req.user!.userId, id, req.body?.method || 'web', lat, lng));
}));
router.post('/assignments/:id/check-out', auth, asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  const { lat, lng } = latLngSchema.parse({
    lat: req.body?.lat,
    lng: req.body?.lng,
  });
  res.json(await scheduleService.checkOut(req.user!.userId, id, req.body?.method || 'web', lat, lng));
}));

router.post('/auto-schedule', requireDynamicPermission('schedules', 'create'), asyncHandler(async (req, res) => {
  const { from, to } = rangeSchema.parse(req.body);
  if (from > to) {
    res.status(400).json({ error: 'Ngay bat dau phai nho hon hoac bang ngay ket thuc' });
    return;
  }
  res.json(await scheduleService.autoSchedule(req.user!.userId, from, to));
}));

const geofenceSchema = z.object({
  zoneId: z.string().uuid().nullable().optional(),
  isGlobal: z.boolean().optional(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  radiusMeters: z.number().int().min(10).max(10000).optional(),
  addressHint: z.string().nullable().optional(),
  allowedWifiSsids: z.array(z.string()).nullable().optional(),
});
router.get('/geofence', requireDynamicPermission('schedules', 'read'), asyncHandler(async (_req, res) => {
  res.json(await scheduleService.listGeofenceConfigs());
}));
router.put('/geofence', requireDynamicPermission('schedules', 'update'), asyncHandler(async (req, res) => {
  res.json(await scheduleService.setGeofence(req.user!.userId, geofenceSchema.parse(req.body)));
}));
router.delete('/geofence/:zoneId', requireDynamicPermission('schedules', 'delete'), asyncHandler(async (req, res) => {
  const { zoneId } = z.object({ zoneId: z.string() }).parse(req.params);
  res.json(await scheduleService.deleteGeofence(req.user!.userId, zoneId));
}));

router.post('/auto-checkout', requireDynamicPermission('schedules', 'update'), asyncHandler(async (_req, res) => {
  res.json(await scheduleService.autoCheckoutStaleAssignments());
}));

router.post('/assignments/:id/admin-confirm', requireDynamicPermission('schedules', 'approve'), asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await scheduleService.adminConfirmAssignment(req.user!.userId, id));
}));

const adminAttendanceSchema = z.object({
  checkInAt: z.string().optional(),
  checkOutAt: z.string().optional(),
  status: z.string().optional(),
});
router.put('/assignments/:id/attendance', requireDynamicPermission('schedules', 'update'), asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await scheduleService.adminFixAttendance(req.user!.userId, id, adminAttendanceSchema.parse(req.body)));
}));

const manualCheckInSchema = z.object({
  assignmentId: z.string().uuid(),
  note: z.string().min(1),
});

router.post('/attendance/manual-checkin', auth, asyncHandler(async (req, res) => {
  const { assignmentId, note } = manualCheckInSchema.parse(req.body);
  res.status(201).json(await scheduleService.requestManualCheckIn(assignmentId, req.user!.userId, note));
}));

router.put('/attendance/:id/approve-manual', requireDynamicPermission('schedules', 'approve'), asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  const { checkInAt, lat, lng } = z.object({
    checkInAt: z.string().datetime().optional(),
    lat: z.coerce.number().optional(),
    lng: z.coerce.number().optional(),
  }).parse(req.body ?? {});
  res.json(await scheduleService.approveManualCheckIn(req.user!.userId, id, {
    checkInAt: checkInAt ? new Date(checkInAt) : undefined,
    lat,
    lng,
  }));
}));

router.put('/attendance/:id/reject-manual', requireDynamicPermission('schedules', 'approve'), asyncHandler(async (req, res) => {
  const { id } = idParam.parse(req.params);
  const { reason } = z.object({ reason: z.string().min(1) }).parse(req.body);
  res.json(await scheduleService.rejectManualCheckIn(req.user!.userId, id, reason));
}));

router.get('/attendance/manual-checkin-requests', requireDynamicPermission('schedules', 'read'), asyncHandler(async (req, res) => {
  const status = req.query.status as string | undefined;
  res.json(await scheduleService.listManualCheckInRequests(status));
}));

router.get('/audit-logs', requireDynamicPermission('schedules', 'read'), asyncHandler(async (req, res) => {
  res.json(await scheduleService.auditLogs({
    page: req.query.page ? parseInt(req.query.page as string, 10) : undefined,
    limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
    category: req.query.category as string | undefined,
    action: req.query.action as string | undefined,
    entityType: req.query.entityType as string | undefined,
    actorId: req.query.actorId as string | undefined,
    fromDate: req.query.fromDate as string | undefined,
    toDate: req.query.toDate as string | undefined,
    search: req.query.search as string | undefined,
  }));
}));

router.get('/audit-logs/stats', requireDynamicPermission('schedules', 'read'), asyncHandler(async (req, res) => {
  res.json(await scheduleService.auditStats({
    fromDate: req.query.fromDate as string | undefined,
    toDate: req.query.toDate as string | undefined,
  }));
}));

export default router;
