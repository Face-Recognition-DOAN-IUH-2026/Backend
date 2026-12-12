import * as jwt from 'jsonwebtoken';
import { MoreThanOrEqual } from 'typeorm';
import { AppDataSource } from '../../data-source';
import { KioskDevice } from '../../entities/KioskDevice';
import { KioskApprovalRequest } from '../../entities/KioskApprovalRequest';
import { HttpError } from '../../../../shared/error-handler';
import { config } from '../../config';

/** Tìm thiết bị Kiosk đang hoạt động theo mã thiết bị. */
export async function findKioskDevice(deviceId: string): Promise<KioskDevice | null> {
  const repo = AppDataSource.getRepository(KioskDevice);
  return repo.findOne({ where: { id: deviceId, isActive: true } });
}

/** Kiểm tra địa chỉ IP có thuộc một thiết bị Kiosk đang hoạt động hay không. */
export async function verifyKioskIp(ip: string): Promise<boolean> {
  const repo = AppDataSource.getRepository(KioskDevice);
  const device = await repo.findOne({ where: { ipAddress: ip, isActive: true } });
  return !!device;
}

/** Sinh mã sự kiện ngắn duy nhất (1 chữ cái + 3 chữ số) cho yêu cầu phê duyệt tại Kiosk. */
async function generateEventCode(): Promise<string> {
  const repo = AppDataSource.getRepository(KioskApprovalRequest);
  for (let attempt = 0; attempt < 5; attempt++) {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const code = letters[Math.floor(Math.random() * 26)] + String(Math.floor(Math.random() * 900) + 100);
    const existing = await repo.findOne({ where: { eventCode: code } });
    if (!existing) return code;
  }
  const latest = await repo.find({ order: { createdAt: 'DESC' }, take: 1 });
  const lastCode = latest.length > 0 ? latest[0].eventCode : 'A000';
  const num = parseInt(lastCode.substring(1), 10) + 1;
  return lastCode[0] + String(num).padStart(3, '0');
}

/** Tạo yêu cầu phê duyệt thủ công tại Kiosk khi nhận diện khuôn mặt thất bại, kèm JWT deviceAuthToken có hiệu lực 5 phút. */
export async function createApprovalRequest(input: {
  kioskDeviceId: string;
  patronId?: string | null;
  patronStudentCode?: string | null;
  failImageUrl?: string | null;
  isbns?: string | null;
}) {
  const repo = AppDataSource.getRepository(KioskApprovalRequest);
  const eventCode = await generateEventCode();
  const deviceAuthToken = jwt.sign(
    {
      sub: eventCode,
      event_code: eventCode,
      patron_id: input.patronId,
      student_code: input.patronStudentCode,
      isbns: input.isbns || null,
      fail_image_url: input.failImageUrl || null,
    },
    config.serviceJwtSecret,
    { expiresIn: 300 },
  );
  const expiresAt = new Date(Date.now() + 300000);
  const entity = repo.create({
    eventCode,
    kioskDeviceId: input.kioskDeviceId,
    patronId: input.patronId || null,
    patronStudentCode: input.patronStudentCode || null,
    failImageUrl: input.failImageUrl || null,
    isbns: input.isbns || null,
    deviceAuthToken,
    status: 'pending',
    expiresAt,
  });
  const saved = await repo.save(entity);
  return {
    id: saved.id,
    event_code: saved.eventCode,
    device_auth_token: saved.deviceAuthToken,
    status: saved.status,
    expires_at: saved.expiresAt.toISOString(),
  };
}

/** Lấy danh sách các yêu cầu phê duyệt Kiosk đang chờ xử lý và chưa hết hạn để hiển thị cho thủ thư. */
export async function getPendingApprovalRequests() {
  const repo = AppDataSource.getRepository(KioskApprovalRequest);
  const rows = await repo.find({
    where: { status: 'pending', expiresAt: MoreThanOrEqual(new Date()) },
    order: { createdAt: 'DESC' },
  });
  return rows.map((r) => ({
    id: r.id,
    event_code: r.eventCode,
    kiosk_device_id: r.kioskDeviceId,
    patron_id: r.patronId,
    patron_student_code: r.patronStudentCode,
    fail_image_url: r.failImageUrl,
    isbns: r.isbns,
    status: r.status,
    created_at: r.createdAt.toISOString(),
    expires_at: r.expiresAt.toISOString(),
  }));
}

/** Tra cứu chi tiết trạng thái của một yêu cầu phê duyệt Kiosk theo mã sự kiện. */
export async function getApprovalRequest(eventCode: string) {
  const repo = AppDataSource.getRepository(KioskApprovalRequest);
  const record = await repo.findOne({ where: { eventCode } });
  if (!record) throw new HttpError(404, 'Approval request not found');
  return {
    id: record.id,
    event_code: record.eventCode,
    kiosk_device_id: record.kioskDeviceId,
    patron_id: record.patronId,
    patron_student_code: record.patronStudentCode,
    fail_image_url: record.failImageUrl,
    isbns: record.isbns,
    status: record.status,
    created_at: record.createdAt.toISOString(),
    expires_at: record.expiresAt.toISOString(),
    approved_by: record.approvedBy,
    approved_at: record.approvedAt?.toISOString() || null,
    reject_reason: record.rejectReason,
  };
}

/** Thủ thư phê duyệt yêu cầu Kiosk đang chờ và còn hạn, chuyển trạng thái sang 'approved'. */
export async function approveRequest(eventCode: string, approvedBy: string) {
  const repo = AppDataSource.getRepository(KioskApprovalRequest);
  const record = await repo.findOne({ where: { eventCode } });
  if (!record) throw new HttpError(404, 'Approval request not found');
  if (record.status !== 'pending') throw new HttpError(400, `Request is already ${record.status}`);
  if (record.expiresAt < new Date()) throw new HttpError(400, 'Approval request has expired');

  record.status = 'approved';
  record.approvedBy = approvedBy;
  record.approvedAt = new Date();
  await repo.save(record);

  return { status: 'approved', event_code: record.eventCode };
}

/** Thủ thư từ chối yêu cầu Kiosk đang chờ và còn hạn, lưu kèm lý do từ chối nếu có. */
export async function rejectRequest(eventCode: string, approvedBy: string, reason?: string) {
  const repo = AppDataSource.getRepository(KioskApprovalRequest);
  const record = await repo.findOne({ where: { eventCode } });
  if (!record) throw new HttpError(404, 'Approval request not found');
  if (record.status !== 'pending') throw new HttpError(400, `Request is already ${record.status}`);
  if (record.expiresAt < new Date()) throw new HttpError(400, 'Approval request has expired');

  record.status = 'rejected';
  record.approvedBy = approvedBy;
  record.rejectReason = reason || null;
  await repo.save(record);

  return { status: 'rejected', event_code: record.eventCode };
}
