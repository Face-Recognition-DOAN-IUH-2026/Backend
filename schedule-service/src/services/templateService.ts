import { Repository } from 'typeorm';
import { AppDataSource } from '../data-source';
import {
  StaffScheduleTemplate,
  StaffShift,
  LibraryZone,
  ScheduleAuditLog,
} from '../entities';
import { NotFoundError, BadRequestError } from '../errors';
import { writeAuditLog } from './scheduleAudit';
import { ensureScheduleTargets as ensureTargets } from './scheduleGuards';

type UserClient = {
  requireActiveStaff(staffId: string): Promise<unknown>;
};

/**
 * TemplateService — persistence + audit for staff schedule templates.
 * Single responsibility: CRUD StaffScheduleTemplate with target validation and audit logging.
 */
export class TemplateService {
  private templates: Repository<StaffScheduleTemplate>;
  private shifts: Repository<StaffShift>;
  private zones: Repository<LibraryZone>;
  private audit: Repository<ScheduleAuditLog>;
  private users: UserClient;

  /** Khởi tạo dịch vụ quản lý mẫu lịch trực với user client và các repository cần thiết. */
  constructor(
    users: UserClient,
    templates: Repository<StaffScheduleTemplate> = AppDataSource.getRepository(StaffScheduleTemplate),
    shifts: Repository<StaffShift> = AppDataSource.getRepository(StaffShift),
    zones: Repository<LibraryZone> = AppDataSource.getRepository(LibraryZone),
    audit: Repository<ScheduleAuditLog> = AppDataSource.getRepository(ScheduleAuditLog),
  ) {
    this.templates = templates;
    this.shifts = shifts;
    this.zones = zones;
    this.audit = audit;
    this.users = users;
  }

  /** Kiểm tra tính hợp lệ của nhân viên, ca trực và khu vực trước khi lưu mẫu lịch. */
  private async ensureScheduleTargets(staffId: string, shiftId: string, zoneId: string) {
    return ensureTargets(this.users, this.shifts, this.zones, staffId, shiftId, zoneId);
  }

  /** Tạo mới mẫu lịch trực cố định sau khi xác thực nhân viên, ca trực, khu vực và ghi nhật ký kiểm toán. */
  async createTemplate(actorId: string, body: Partial<StaffScheduleTemplate>) {
    await this.ensureScheduleTargets(body.staffId!, body.shiftId!, body.zoneId!);
    const template = await this.templates.save(this.templates.create(body));
    await writeAuditLog(this.audit, 'template.created', 'staff_schedule_template', template.id, actorId, body);
    return template;
  }

  /** Lấy danh sách các mẫu lịch trực đang hoạt động sắp xếp theo thứ trong tuần và ngày tạo. */
  async listTemplates() {
    return this.templates.find({ where: { isActive: true }, order: { dayOfWeek: 'ASC', createdAt: 'DESC' } });
  }

  /** Cập nhật mẫu lịch trực theo mã, kiểm tra lại đối tượng liên kết và ghi nhật ký kiểm toán. */
  async updateTemplate(actorId: string, id: string, body: Partial<StaffScheduleTemplate>) {
    const template = await this.templates.findOneBy({ id });
    if (!template) throw new NotFoundError('Template not found');
    const next = { ...template, ...body };
    await this.ensureScheduleTargets(next.staffId, next.shiftId, next.zoneId);
    Object.assign(template, body);
    const saved = await this.templates.save(template);
    await writeAuditLog(this.audit, 'template.updated', 'staff_schedule_template', id, actorId, body);
    return saved;
  }

  /** Ngừng kích hoạt mẫu lịch trực theo mã và ghi nhật ký kiểm toán. */
  async deleteTemplate(actorId: string, id: string) {
    const template = await this.templates.findOneBy({ id });
    if (!template) throw new NotFoundError('Template not found');
    template.isActive = false;
    await this.templates.save(template);
    await writeAuditLog(this.audit, 'template.deactivated', 'staff_schedule_template', id, actorId, null);
    return { deleted: true, id };
  }
}
