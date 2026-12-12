import { AppDataSource } from '../data-source';
import {
  LibraryZone,
  ScheduleAuditLog,
  StaffAttendance,
  StaffSchedule,
  StaffScheduleTemplate,
  StaffShift,
  GeofenceConfig,
} from '../entities';
import { UserServiceClient } from '../clients/UserServiceClient';
import { ZoneService } from './zoneService';
import { ShiftService } from './shiftService';
import { TemplateService } from './templateService';
import { AuditService } from './auditService';
import { GeofenceService } from './geofenceService';
import { AttendanceService } from './attendanceService';
import { AssignmentService } from './assignmentService';

/**
 * ScheduleService — public facade over the schedule domain services.
 *
 * Routes, internal handlers and existing tests depend on this single entry
 * point, so every public method keeps its original name and signature and
 * only delegates to the owning domain service:
 *
 *   - ZoneService / ShiftService / TemplateService / PreferenceService  (config CRUD)
 *   - AssignmentService  (assignments, bulk create, auto-scheduling)
 *   - AttendanceService  (check-in/out, manual check-in approval)
 *   - GeofenceService    (geofence config + check-in location verification)
 *   - AuditService       (audit trail queries)
 *
 * Repositories are declared first, in the original order, so the
 * `AppDataSource.getRepository(...)` call sequence observed by tests is
 * unchanged; every domain service receives them explicitly as arguments.
 */
export class ScheduleService {
  private zones = AppDataSource.getRepository(LibraryZone);
  private shifts = AppDataSource.getRepository(StaffShift);
  private templates = AppDataSource.getRepository(StaffScheduleTemplate);
  private schedules = AppDataSource.getRepository(StaffSchedule);
  private attendance = AppDataSource.getRepository(StaffAttendance);
  private audit = AppDataSource.getRepository(ScheduleAuditLog);
  private geofence = AppDataSource.getRepository(GeofenceConfig);
  private users = new UserServiceClient();

  // Domain services — receive the repositories above explicitly so the
  // AppDataSource.getRepository() call order (relied on by tests) is unchanged.
  private zoneSvc = new ZoneService(this.zones, this.schedules, this.templates, this.audit);
  private shiftSvc = new ShiftService(this.shifts, this.schedules, this.templates, this.audit);
  private templateSvc = new TemplateService(this.users, this.templates, this.shifts, this.zones, this.audit);
  private auditSvc = new AuditService(this.audit, this.users, this.shifts, this.zones);
  private geofenceSvc = new GeofenceService(this.geofence, this.zones, this.schedules, this.audit);
  private attendanceSvc = new AttendanceService(
    this.attendance, this.schedules, this.shifts, this.geofence, this.audit, this.users, this.geofenceSvc,
  );
  private assignmentSvc = new AssignmentService(
    this.schedules, this.shifts, this.zones, this.templates, this.attendance, this.audit, this.users,
  );

  /** Lấy danh sách nhân viên từ user-service, có thể lọc theo danh sách mã nhân viên. */
  async listStaff(ids?: string[]) {
    return this.users.listStaff(ids);
  }

  /** Trả về trạng thái hoạt động của schedule-service phục vụ kiểm tra health check. */
  async health() {
    return { status: 'ok', service: 'schedule-service' };
  }

  /** Tạo mới một khu vực thư viện và ghi nhận thao tác vào nhật ký kiểm toán. */
  async createZone(actorId: string, body: Partial<LibraryZone>) {
    return this.zoneSvc.createZone(actorId, body);
  }

  /** Lấy danh sách các khu vực thư viện hiện có. */
  async listZones() {
    return this.zoneSvc.listZones();
  }

  /** Cập nhật thông tin khu vực thư viện theo mã và ghi nhật ký kiểm toán. */
  async updateZone(actorId: string, id: string, body: Partial<LibraryZone>) {
    return this.zoneSvc.updateZone(actorId, id, body);
  }

  /** Ngừng kích hoạt khu vực thư viện theo mã và hủy các lịch phân công liên quan. */
  async deleteZone(actorId: string, id: string) {
    return this.zoneSvc.deleteZone(actorId, id);
  }

  /** Tạo mới ca trực nhân viên và xóa cache danh sách ca trực. */
  async createShift(actorId: string, body: Partial<StaffShift>) {
    return this.shiftSvc.createShift(actorId, body);
  }

  /** Lấy danh sách các ca trực sắp xếp theo giờ bắt đầu. */
  async listShifts() {
    return this.shiftSvc.listShifts();
  }

  /** Cập nhật thông tin ca trực theo mã và làm mới cache danh sách. */
  async updateShift(actorId: string, id: string, body: Partial<StaffShift>) {
    return this.shiftSvc.updateShift(actorId, id, body);
  }

  /** Ngừng kích hoạt ca trực theo mã và hủy các lịch phân công, mẫu lịch phụ thuộc. */
  async deleteShift(actorId: string, id: string) {
    return this.shiftSvc.deleteShift(actorId, id);
  }

  /** Tạo mới mẫu lịch trực cố định sau khi xác thực nhân viên, ca trực và khu vực. */
  async createTemplate(actorId: string, body: Partial<StaffScheduleTemplate>) {
    return this.templateSvc.createTemplate(actorId, body);
  }

  /** Lấy danh sách các mẫu lịch trực đang hoạt động. */
  async listTemplates() {
    return this.templateSvc.listTemplates();
  }

  /** Cập nhật mẫu lịch trực theo mã và kiểm tra lại các đối tượng liên kết. */
  async updateTemplate(actorId: string, id: string, body: Partial<StaffScheduleTemplate>) {
    return this.templateSvc.updateTemplate(actorId, id, body);
  }

  /** Ngừng kích hoạt mẫu lịch trực theo mã và ghi nhật ký kiểm toán. */
  async deleteTemplate(actorId: string, id: string) {
    return this.templateSvc.deleteTemplate(actorId, id);
  }

  /** Sinh tự động các lịch phân công trong khoảng ngày dựa trên các mẫu lịch đang hoạt động. */
  async generateFromTemplate(actorId: string, from: string, to: string) {
    return this.assignmentSvc.generateFromTemplate(actorId, from, to);
  }

  /** Truy vấn danh sách lịch phân công có phân trang, bộ lọc và thông tin chi tiết đính kèm. */
  async listAssignments(filters: { from?: string; to?: string; staffId?: string; zoneId?: string; shiftId?: string; status?: string; page?: number; limit?: number }) {
    return this.assignmentSvc.listAssignments(filters);
  }

  /** Tạo mới một lịch phân công sau khi kiểm tra toàn bộ điều kiện xung đột và sức chứa ca. */
  async createAssignment(actorId: string, body: Partial<StaffSchedule>, force?: boolean) {
    return this.assignmentSvc.createAssignment(actorId, body, force);
  }

  /** Cập nhật lịch phân công theo mã, kiểm tra xung đột và phát sự kiện thay đổi lịch. */
  async updateAssignment(actorId: string, id: string, body: Partial<StaffSchedule>, force?: boolean) {
    return this.assignmentSvc.updateAssignment(actorId, id, body, force);
  }

  /** Điều chuyển lịch phân công sang ca, khu vực hoặc ngày mới và ghi nhật ký di chuyển. */
  async moveAssignment(actorId: string, id: string, body: Partial<StaffSchedule>) {
    return this.assignmentSvc.moveAssignment(actorId, id, body);
  }

  /** Hủy lịch phân công theo mã và phát sự kiện thông báo thay đổi lịch. */
  async deleteAssignment(actorId: string, id: string) {
    return this.assignmentSvc.deleteAssignment(actorId, id);
  }

  /** Hủy hàng loạt lịch phân công chưa hoàn thành trong khoảng ngày chọn và tùy chọn gửi thông báo. */
  async deleteWeekAssignments(actorId: string, from: string, to: string, notify: boolean) {
    return this.assignmentSvc.deleteWeekAssignments(actorId, from, to, notify);
  }

  /** Lấy danh sách lịch phân công của riêng một nhân viên trong khoảng ngày yêu cầu. */
  async listMine(staffId: string, from?: string, to?: string) {
    return this.assignmentSvc.listMine(staffId, from, to);
  }

  /** Nhân viên tự xác nhận nhận ca trực được phân công cho mình. */
  async confirmAssignment(staffId: string, id: string) {
    return this.assignmentSvc.confirmAssignment(staffId, id);
  }

  /** Quản trị viên xác nhận lịch phân công cho nhân viên theo mã lịch trực. */
  async adminConfirmAssignment(actorId: string, id: string) {
    return this.assignmentSvc.adminConfirmAssignment(actorId, id);
  }

  /** Quản trị viên chỉnh sửa trực tiếp thời gian vào/ra hoặc trạng thái chấm công của lịch trực. */
  async adminFixAttendance(actorId: string, scheduleId: string, body: { checkInAt?: string; checkOutAt?: string; status?: string }) {
    return this.attendanceSvc.adminFixAttendance(actorId, scheduleId, body);
  }

  /** Ghi nhận giờ ra ca cho nhân viên và cập nhật trạng thái hoàn thành hoặc về sớm. */
  async checkOut(staffId: string, id: string, method = 'web', lat?: number, lng?: number) {
    return this.attendanceSvc.checkOut(staffId, id, method, lat, lng);
  }

  /** Tự động chốt ca cho các lịch trực đang thực hiện nhưng đã quá giờ kết thúc ca. */
  async autoCheckoutStaleAssignments() {
    return this.attendanceSvc.autoCheckoutStaleAssignments();
  }

  /** Tạo hàng loạt lịch phân công trong một giao dịch duy nhất kèm kiểm tra xung đột. */
  async createAssignmentsBulk(actorId: string, items: Array<{ staffId: string; shiftId: string; zoneId: string; workDate: string; note?: string | null; status?: string }>, force?: boolean) {
    return this.assignmentSvc.createAssignmentsBulk(actorId, items, force);
  }

  /** Chạy thuật toán đề xuất phân công tự động từ mẫu lịch và lấp đầy các ca còn thiếu người. */
  async autoSchedule(actorId: string, from: string, to: string) {
    return this.assignmentSvc.autoSchedule(actorId, from, to);
  }

  /** Tạo hoặc cập nhật cấu hình vùng định vị điểm danh toàn thư viện hoặc theo khu vực. */
  async setGeofence(actorId: string, body: { zoneId?: string | null; latitude: number; longitude: number; radiusMeters?: number; addressHint?: string | null; allowedWifiSsids?: string[] | null; isGlobal?: boolean }) {
    return this.geofenceSvc.setGeofence(actorId, body);
  }

  /** Lấy danh sách các cấu hình vùng định vị điểm danh đang hoạt động. */
  async listGeofenceConfigs() {
    return this.geofenceSvc.listGeofenceConfigs();
  }

  /** Vô hiệu hóa cấu hình vùng định vị điểm danh toàn cục hoặc theo mã khu vực. */
  async deleteGeofence(actorId: string, zoneId: string) {
    return this.geofenceSvc.deleteGeofence(actorId, zoneId);
  }

  /** Lấy thông tin vùng định vị áp dụng cho một lịch phân công để hiển thị trên bản đồ client. */
  async getAssignmentGeofence(staffId: string, assignmentId: string) {
    return this.geofenceSvc.getAssignmentGeofence(staffId, assignmentId);
  }

  /** Thực hiện điểm danh vào ca cho nhân viên sau khi xác thực vị trí GPS theo geofence. */
  async checkIn(staffId: string, id: string, method = 'web', lat?: number, lng?: number) {
    return this.attendanceSvc.checkIn(staffId, id, method, lat, lng);
  }

  /** Gửi yêu cầu điểm danh thủ công kèm lý do khi nhân viên chưa thể check-in bình thường. */
  async requestManualCheckIn(assignmentId: string, staffId: string, note: string) {
    return this.attendanceSvc.requestManualCheckIn(assignmentId, staffId, note);
  }

  /** Quản trị viên phê duyệt yêu cầu điểm danh thủ công và xác thực vị trí GPS nếu có geofence. */
  async approveManualCheckIn(
    adminId: string,
    attendanceId: string,
    checkInAtOrOptions?: Date | { checkInAt?: Date; lat?: number; lng?: number },
  ) {
    return this.attendanceSvc.approveManualCheckIn(adminId, attendanceId, checkInAtOrOptions);
  }

  /** Từ chối yêu cầu điểm danh thủ công đang chờ duyệt kèm lý do. */
  async rejectManualCheckIn(adminId: string, attendanceId: string, reason: string) {
    return this.attendanceSvc.rejectManualCheckIn(adminId, attendanceId, reason);
  }

  /** Lấy danh sách yêu cầu điểm danh thủ công theo trạng thái kèm thông tin nhân viên và lịch trực. */
  async listManualCheckInRequests(status?: string) {
    return this.attendanceSvc.listManualCheckInRequests(status);
  }

  /** Truy vấn danh sách nhật ký kiểm toán có phân trang, bộ lọc và thông tin đối tượng liên quan. */
  async auditLogs(filters: {
    page?: number;
    limit?: number;
    category?: string;
    action?: string;
    entityType?: string;
    actorId?: string;
    fromDate?: string;
    toDate?: string;
    search?: string;
  } = {}) {
    return this.auditSvc.auditLogs(filters);
  }

  /** Thống kê số lượng thao tác kiểm toán theo ngày, tuần, hành động, nhân viên và khung giờ. */
  async auditStats(filters: { fromDate?: string; toDate?: string }) {
    return this.auditSvc.auditStats(filters);
  }
}

export const scheduleService = new ScheduleService();
