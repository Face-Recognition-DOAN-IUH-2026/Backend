import { Between, In, Not, Repository } from 'typeorm';
import {
  LibraryZone,
  ScheduleAuditLog,
  StaffSchedule,
  StaffScheduleTemplate,
  StaffShift,
} from '../../entities';
import { localDate } from '../scheduleDate';
import { writeAuditLog } from '../scheduleAudit';

export interface AutoScheduleDeps {
  schedules: Repository<StaffSchedule>;
  shifts: Repository<StaffShift>;
  zones: Repository<LibraryZone>;
  templates: Repository<StaffScheduleTemplate>;
  audit: Repository<ScheduleAuditLog>;
  listStaff: (ids?: string[]) => Promise<any[]>;
}

/** Đề xuất phân công tự động theo hai bước: ưu tiên áp dụng mẫu lịch trước, sau đó lấp đầy các ca thiếu người theo khối lượng công việc tăng dần. */
export async function runAutoSchedule(deps: AutoScheduleDeps, actorId: string, from: string, to: string) {
  const activeShifts = await deps.shifts.findBy({ isActive: true });
  const activeZones = await deps.zones.findBy({ isActive: true });
  const allStaff = await deps.listStaff();
  const staff = allStaff.filter((s: any) => s.role === 'admin' || s.role === 'staff');
  const existingAssignments = await deps.schedules.find({
    where: { workDate: Between(from, to), status: Not(In(['cancelled'])) },
  });

  // Templates with validFrom/validTo date range filtering
  const allTemplates = await deps.templates.findBy({ isActive: true });

  const proposed: Array<{ staffId: string; shiftId: string; zoneId: string; workDate: string; note: string }> = [];
  const skipped: string[] = [];
  const today = localDate(new Date());
  const todayDate = new Date(`${today}T00:00:00`);
  const fromDate = new Date(`${from}T00:00:00`);
  if (fromDate < todayDate) fromDate.setTime(todayDate.getTime());
  const cursor = fromDate;
  const end = new Date(`${to}T00:00:00`);
  const actualFrom = localDate(cursor);

  const staffWorkload = new Map<string, number>();
  for (const s of staff) {
    const count = existingAssignments.filter((a) => a.staffId === s.id).length;
    staffWorkload.set(s.id, count);
  }

  // Build Maps for O(1) lookups (replaces .find() in inner loops)
  const staffMap = new Map(staff.map((s) => [s.id, s]));
  const shiftMap = new Map(activeShifts.map((s) => [s.id, s]));
  const zoneMap = new Map(activeZones.map((z) => [z.id, z]));

  // Build Set of existing assignment composite keys for O(1) conflict check
  const existingKeys = new Set(
    existingAssignments.map((a) => `${a.staffId}:${a.workDate}:${a.shiftId}:${a.zoneId}`),
  );

  // Helper: check time overlap between two shifts
  const shiftsOverlap = (shiftA: typeof activeShifts[0], shiftB: typeof activeShifts[0]) =>
    shiftA.startTime < shiftB.endTime && shiftA.endTime > shiftB.startTime;

  // Helper: get all assignments for a staff on a given day (existing + proposed) using Maps
  const staffDayMap = new Map<string, Array<typeof existingAssignments[0] | typeof proposed[0]>>();
  for (const a of existingAssignments) {
    const key = `${a.staffId}:${a.workDate}`;
    const list = staffDayMap.get(key) || [];
    list.push(a);
    staffDayMap.set(key, list);
  }

  const getStaffDayAssignments = (staffId: string, workDate: string) => {
    const key = `${staffId}:${workDate}`;
    const existing = staffDayMap.get(key) || [];
    const newProposed = proposed.filter((p) => p.staffId === staffId && p.workDate === workDate);
    return [...existing, ...newProposed];
  };

  const understaffed: Array<{ shiftId: string; zoneId: string; workDate: string; needed: number; shiftName?: string; zoneName?: string }> = [];

  while (cursor <= end) {
    const workDate = localDate(cursor);
    if (workDate < today) { cursor.setDate(cursor.getDate() + 1); continue; }

    const dayOfWeek = cursor.getDay();

    // ── PASS 1: Apply templates (hard assignments) ──────────────────────────
    const validDayTemplates = allTemplates.filter((t) => {
      if (t.dayOfWeek !== dayOfWeek) return false;
      if (t.validFrom && workDate < t.validFrom) return false;
      if (t.validTo && workDate > t.validTo) return false;
      return true;
    });

    for (const t of validDayTemplates) {
      if (!staffMap.has(t.staffId)) continue;
      if (!shiftMap.has(t.shiftId)) continue;
      if (!zoneMap.has(t.zoneId)) continue;
      const tKey = `${t.staffId}:${workDate}:${t.shiftId}:${t.zoneId}`;
      if (existingKeys.has(tKey)) {
        skipped.push(`template_exists:${t.staffId}:${workDate}`);
        continue;
      }
      if (proposed.some((p) => p.staffId === t.staffId && p.workDate === workDate && p.shiftId === t.shiftId && p.zoneId === t.zoneId)) {
        continue;
      }
      const dayAssignments = getStaffDayAssignments(t.staffId, workDate);
      const hasZoneConflict = dayAssignments.some((a) => a.zoneId !== t.zoneId);
      if (hasZoneConflict) { skipped.push(`template_zone_conflict:${t.staffId}:${workDate}`); continue; }
      const templateShift = shiftMap.get(t.shiftId)!;
      const hasTimeOverlap = dayAssignments.some((a) => {
        if (a.shiftId === t.shiftId) return false;
        const existingShift = shiftMap.get(a.shiftId);
        return existingShift ? shiftsOverlap(templateShift, existingShift) : false;
      });
      if (hasTimeOverlap) { skipped.push(`template_time_overlap:${t.staffId}:${workDate}`); continue; }

      proposed.push({ staffId: t.staffId, shiftId: t.shiftId, zoneId: t.zoneId, workDate, note: `Auto-scheduled (template: ${t.name})` });
      staffWorkload.set(t.staffId, (staffWorkload.get(t.staffId) || 0) + 1);
    }

    // ── PASS 2: Fill remaining gaps with scoring algorithm ──────────────────
    for (const shift of activeShifts) {
      for (const zone of activeZones) {
        const existing = existingAssignments.filter((a) => a.workDate === workDate && a.shiftId === shift.id && a.zoneId === zone.id);
        const alreadyProposed = proposed.filter((p) => p.workDate === workDate && p.shiftId === shift.id && p.zoneId === zone.id);
        const currentTotal = existing.length + alreadyProposed.length;
        const neededByMin = Math.max(0, (shift.minStaff || 1) - currentTotal);
        const neededByMax = shift.maxStaff ? Math.max(0, shift.maxStaff - currentTotal) : Infinity;
        const needed = Math.min(neededByMin, neededByMax);
        if (needed <= 0) continue;

        const sortedStaff = [...staff].sort((a, b) => {
          const aLoad = staffWorkload.get(a.id) || 0;
          const bLoad = staffWorkload.get(b.id) || 0;
          return aLoad - bLoad;
        });

        let assigned = 0;
        for (const s of sortedStaff) {
          if (assigned >= needed) break;
          if (proposed.some((p) => p.staffId === s.id && p.workDate === workDate && p.shiftId === shift.id && p.zoneId === zone.id)) continue;
          if (existing.some((e) => e.staffId === s.id)) continue;

          const sameDayAssignments = getStaffDayAssignments(s.id, workDate);

          let hasZoneConflict = false;
          for (const a of sameDayAssignments) {
            if (a.zoneId !== zone.id) { hasZoneConflict = true; break; }
          }
          if (hasZoneConflict) { skipped.push(`zone_conflict:${s.id}:${workDate}`); continue; }

          const shiftDef = shiftMap.get(shift.id)!;
          let hasTimeOverlap = false;
          for (const a of sameDayAssignments) {
            if (a.shiftId !== shift.id) {
              const existingShiftDef = shiftMap.get(a.shiftId);
              if (existingShiftDef && shiftsOverlap(shiftDef, existingShiftDef)) {
                hasTimeOverlap = true;
                break;
              }
            }
          }
          if (hasTimeOverlap) { skipped.push(`time_overlap:${s.id}:${workDate}`); continue; }

          proposed.push({ staffId: s.id, shiftId: shift.id, zoneId: zone.id, workDate, note: 'Auto-scheduled' });
          staffWorkload.set(s.id, (staffWorkload.get(s.id) || 0) + 1);
          assigned++;
        }

        if (assigned < needed) {
          understaffed.push({
            shiftId: shift.id,
            zoneId: zone.id,
            workDate,
            needed: needed - assigned,
            shiftName: (shift as any).name,
            zoneName: (zone as any).name,
          });
        }
      }
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  await writeAuditLog(deps.audit, 'auto_schedule.generated', 'staff_schedule', null, actorId, { from, to, proposed: proposed.length, skipped: skipped.length });
  return { proposed, skipped: skipped.length, total: proposed.length, actualFrom, actualTo: to, understaffed };
}
