import { EntityManager, In, Not, Repository } from 'typeorm';
import { StaffSchedule, StaffShift } from '../../entities';
import { BadRequestError, ConflictError } from '../../errors';
import { localDate } from '../scheduleDate';
import { requireShift } from '../scheduleGuards';

/** Tạo khóa số nguyên cho pg_advisory_xact_lock từ mã ca, khu vực và ngày làm việc để tránh xung đột đồng thời. */
export function advisoryLockKey(shiftId: string, zoneId: string, workDate: string): number {
  let hash = 0;
  const str = `${shiftId}::${zoneId}::${workDate}`;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash |= 0;
  }
  return Math.abs(hash);
}

/** Kiểm tra ngày làm việc phải từ hôm qua trở về sau, ném BadRequestError nếu nằm xa hơn trong quá khứ. */
export async function ensureFutureDate(workDate: string) {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const minDate = localDate(yesterday);
  if (workDate < minDate) {
    throw new BadRequestError('Work date must be today or in the future');
  }
}

/** Kiểm tra nhân viên đã được phân công vào cùng ca, khu vực và ngày hay chưa; ném ConflictError hoặc trả cảnh báo nếu force. */
export async function ensureNoDuplicateAssignment(
  schedules: Repository<StaffSchedule>,
  staffId: string,
  shiftId: string,
  zoneId: string,
  workDate: string,
  exceptId?: string,
  force?: boolean,
) {
  const where: any = {
    staffId,
    shiftId,
    zoneId,
    workDate,
    status: Not(In(['cancelled', 'completed'])),
  };
  if (exceptId) where.id = Not(exceptId);
  const existing = await schedules.findOne({ where });
  if (existing) {
    if (force) return 'Staff is already assigned to this shift and zone';
    throw new ConflictError('Staff is already assigned to this shift and zone');
  }
  return undefined;
}

/** Kiểm tra nhân viên không bị phân công ở hai khu vực khác nhau trong cùng một ngày; ném lỗi hoặc cảnh báo nếu force. */
export async function ensureNoZoneConflictOnSameDay(
  schedules: Repository<StaffSchedule>,
  staffId: string,
  zoneId: string,
  workDate: string,
  exceptId?: string,
  force?: boolean,
) {
  const where: any = {
    staffId,
    workDate,
    status: Not(In(['cancelled'])),
  };
  if (exceptId) where.id = Not(exceptId);
  const existing = await schedules.findOne({ where });
  if (existing && existing.zoneId !== zoneId) {
    if (force) return 'Staff is already assigned to a different zone on this day';
    throw new ConflictError('Staff is already assigned to a different zone on this day');
  }
  return undefined;
}

/** Kiểm tra khung giờ ca mới không bị chồng chéo với các ca khác của cùng nhân viên trong ngày. */
export async function ensureNoShiftTimeOverlap(
  schedules: Repository<StaffSchedule>,
  shifts: Repository<StaffShift>,
  staffId: string,
  shiftId: string,
  workDate: string,
  exceptId?: string,
  force?: boolean,
) {
  const newShift = await requireShift(shifts, shiftId);
  const newStart = newShift.startTime.slice(0, 5);
  const newEnd = newShift.endTime.slice(0, 5);

  const where: any = {
    staffId,
    workDate,
    status: Not(In(['cancelled'])),
  };
  if (exceptId) where.id = Not(exceptId);

  const existingAssignments = await schedules.find({ where });

  const shiftIds = [...new Set(existingAssignments.map((a) => a.shiftId))];
  if (shiftIds.length === 0) return undefined;

  const existingShifts = await shifts.find({
    where: { id: In(shiftIds), isActive: true },
  });
  const shiftMap = new Map(existingShifts.map((s) => [s.id, s]));

  for (const assignment of existingAssignments) {
    if (assignment.shiftId === shiftId) continue;
    const existingShift = shiftMap.get(assignment.shiftId);
    if (!existingShift) continue;
    const existStart = existingShift.startTime.slice(0, 5);
    const existEnd = existingShift.endTime.slice(0, 5);
    if (newStart < existEnd && newEnd > existStart) {
      const msg = `New shift time (${newStart}-${newEnd}) overlaps with existing shift "${existingShift.name}" (${existStart}-${existEnd}) on ${workDate}`;
      if (force) return msg;
      throw new ConflictError(msg);
    }
  }
  return undefined;
}

/** Kiểm tra số lượng nhân viên hiện tại trong ca và khu vực chưa vượt quá giới hạn maxStaff. */
export async function ensureNoOverstaffing(
  schedules: Repository<StaffSchedule>,
  shifts: Repository<StaffShift>,
  shiftId: string,
  zoneId: string,
  workDate: string,
  force?: boolean,
  manager?: EntityManager,
) {
  const shift = await requireShift(shifts, shiftId);
  if (!shift.maxStaff) return undefined;
  const repo = manager ? manager.getRepository(StaffSchedule) : schedules;
  const count = await repo.count({
    where: { shiftId, zoneId, workDate, status: Not(In(['cancelled', 'completed'])) },
  });
  if (count >= shift.maxStaff) {
    const msg = `Shift is already at maximum capacity (${shift.maxStaff} staff)`;
    if (force) return msg;
    throw new ConflictError(msg);
  }
  return undefined;
}
