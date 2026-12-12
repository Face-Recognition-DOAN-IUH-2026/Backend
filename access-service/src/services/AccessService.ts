import { Between, In } from 'typeorm';
import { randomUUID } from 'crypto';
import { AppDataSource } from '../data-source';
import { AccessLog } from '../entities/AccessLog';
import { KioskDevice } from '../entities/KioskDevice';
import { PatronAccessState } from '../entities/PatronAccessState';
import {
  AccessRealtimeEvent,
  AccessRealtimeEventSchema,
  AccessStatus,
  AccessType,
  ACTIVE_CAMERA_IDS,
  ACCESS_STATUSES,
  RecognitionEventInputSchema,
} from '../contracts';
import { UserServiceClient } from '../clients/UserServiceClient';
import { realtimeHub } from '../realtime/RealtimeHub';
import { getAccessCounters, incrementAccessCounter } from '../redis';
import { HttpError } from '../../../shared/error-handler';
import * as kioskOps from './access/kiosk';
import * as statsOps from './access/stats';

const logRepo = () => AppDataSource.getRepository(AccessLog);
const stateRepo = () => AppDataSource.getRepository(PatronAccessState);
const users = new UserServiceClient();

/** Chuyển đổi giá trị thời gian (Date hoặc chuỗi) sang chuỗi ISO-8601; mặc định lấy thời điểm hiện tại nếu rỗng. */
function toIso(value: Date | string | undefined | null) {
  if (!value) return new Date().toISOString();
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** Chuẩn hóa trạng thái nhận diện thô (ví dụ 'success' -> 'granted', 'unknown' -> 'no_match') về tập AccessStatus hợp lệ. */
function normalizeStatus(status: unknown): AccessStatus {
  if (status === 'success') return 'granted';
  if (status === 'unknown') return 'no_match';
  if (typeof status === 'string' && (ACCESS_STATUSES as readonly string[]).includes(status)) return status as AccessStatus;
  return 'error';
}

/** Quy đổi trạng thái lưu DB ('success') sang trạng thái công khai ('granted') khi trả về API. */
function publicStatus(log: AccessLog) {
  return log.status === 'success' ? 'granted' : log.status;
}

/** Gọi user-service theo lô để bổ sung họ tên, email, mã sinh viên và số thẻ cho danh sách nhật ký ra/vào. */
async function enrichLogs(logs: AccessLog[]) {
  const userMap = await users.getUsers(logs.map((log) => log.patronId || '').filter(Boolean));
  return logs.map((log) => {
    const user = log.patronId ? userMap.get(log.patronId) : null;
    return {
      id: log.id,
      patron_id: log.patronId,
      access_type: log.accessType,
      verify_method: log.verifyMethod,
      confidence: log.confidence,
      camera_id: log.cameraId,
      image_url: log.imageUrl,
      status: publicStatus(log),
      access_time: log.accessTime,
      created_at: log.accessTime,
      event_id: log.eventId,
      source: log.source,
      user: user
        ? {
            id: user.id,
            full_name: user.fullName,
            fullName: user.fullName,
            email: user.email,
            student_code: user.studentCode,
            studentCode: user.studentCode,
            card_number: user.cardNumber,
            cardNumber: user.cardNumber,
          }
        : null,
      full_name: user?.fullName || null,
      student_code: user?.studentCode || null,
    };
  });
}

export class AccessService {
  /** Tiếp nhận sự kiện nhận diện khuôn mặt từ camera/kiosk, lưu log, cập nhật trạng thái hiện diện hoặc bộ đếm lỗi, rồi phát realtime. */
  async recordRecognitionEvent(input: any): Promise<AccessRealtimeEvent> {
    const parsedInput = RecognitionEventInputSchema.parse(input || {});
    const status = normalizeStatus(parsedInput.status);
    const cameraId = String(parsedInput.camera_id || 'unknown');
    const patronId = parsedInput.patron_id ? String(parsedInput.patron_id) : null;
    let accessType = parsedInput.access_type ? String(parsedInput.access_type) as AccessType : null;
    const occurredAt = toIso(parsedInput.occurred_at);

    if (!accessType && cameraId === 'entry_gate') accessType = 'entry';
    if (!accessType && cameraId === 'exit_gate') accessType = 'exit';
    if (!accessType && cameraId === 'kiosk' && patronId) {
      const state = await stateRepo().findOne({ where: { patronId } });
      accessType = state?.currentStatus === 'inside' ? 'exit' : 'entry';
    }

    const event: AccessRealtimeEvent = {
      event_id: String(parsedInput.event_id || randomUUID()),
      event_type: 'camera_event',
      camera_id: cameraId,
      access_type: accessType,
      status,
      patron_id: patronId,
      student_code: parsedInput.student_code || null,
      full_name: parsedInput.full_name || null,
      score: typeof parsedInput.score === 'number' ? parsedInput.score : parsedInput.confidence ?? null,
      bbox: parsedInput.bbox ?? null,
      landmarks: parsedInput.landmarks ?? null,
      occurred_at: occurredAt,
      source: parsedInput.source || 'face-recognition-service',
      image_url: parsedInput.image_url || null,
    };

    const realtimeEvent = AccessRealtimeEventSchema.parse(event);

    if (status === 'granted' && patronId && accessType) {
      await logRepo().save(logRepo().create({
        id: parsedInput.log_id || undefined,
        patronId,
        accessType,
        verifyMethod: parsedInput.verify_method || 'face',
        confidence: realtimeEvent.score ?? null,
        cameraId,
        imageUrl: realtimeEvent.image_url || null,
        status: 'success',
        eventId: realtimeEvent.event_id,
        source: realtimeEvent.source,
        accessTime: new Date(occurredAt),
      }));
      await this.upsertState(patronId, accessType, cameraId, new Date(occurredAt));
    }

    if (status === 'spoof') {
      await logRepo().save(logRepo().create({
        patronId,
        accessType: accessType || 'entry',
        verifyMethod: parsedInput.verify_method || 'face',
        confidence: realtimeEvent.score ?? null,
        cameraId,
        imageUrl: realtimeEvent.image_url || null,
        status: 'spoof',
        eventId: realtimeEvent.event_id,
        source: realtimeEvent.source,
        accessTime: new Date(occurredAt),
      }));
      await this.safeIncrementCounter(cameraId, 'spoof');
    }

    if (status === 'no_match') {
      await this.safeIncrementCounter(cameraId, 'no_match');
    }

    await realtimeHub.publish(realtimeEvent);
    return realtimeEvent;
  }

  /** Tăng bộ đếm sự kiện 'spoof' hoặc 'no_match' trên Redis theo cơ chế fail-open, chỉ ghi cảnh báo nếu lỗi. */
  private async safeIncrementCounter(cameraId: string, status: 'spoof' | 'no_match'): Promise<void> {
    try {
      await incrementAccessCounter({ cameraId, status });
    } catch (err: any) {
      console.warn('[AccessService] counter increment failed (fail-open):', err?.message);
    }
  }

  /** Lấy danh sách các lượt ra/vào gần nhất trên các camera đang hoạt động (tối đa 100 bản ghi), kèm thông tin độc giả. */
  async getRecent(limit = 20) {
    const logs = await logRepo().find({
      where: { cameraId: In([...ACTIVE_CAMERA_IDS]) },
      order: { accessTime: 'DESC' },
      take: Math.min(limit, 100),
    });
    return enrichLogs(logs);
  }

  /** Truy vấn nhật ký ra/vào có lọc theo mã độc giả, khoảng thời gian và giới hạn số lượng, kèm thông tin độc giả. */
  async getLogs(query: { patronId?: string; dateFrom?: string; dateTo?: string; limit?: number }) {
    const where: any = { cameraId: In([...ACTIVE_CAMERA_IDS]) };
    if (query.patronId) {
      where.patronId = query.patronId;
    }
    if (query.dateFrom || query.dateTo) {
      const from = query.dateFrom ? new Date(query.dateFrom) : new Date('1970-01-01T00:00:00Z');
      const to = query.dateTo ? new Date(query.dateTo) : new Date();
      where.accessTime = Between(from, to);
    }
    const logs = await logRepo().find({
      where,
      order: { accessTime: 'DESC' },
      take: Math.min(query.limit || 200, 1000),
    });
    return enrichLogs(logs);
  }

  /** Lấy danh sách độc giả đang ở trong thư viện, tự động đánh dấu ra ngoài nếu tài khoản đã xóa hoặc ở quá 24 giờ. */
  async getActive() {
    const MAX_INSIDE_HOURS = 24;
    const states = await stateRepo().find({
      where: { currentStatus: 'inside' },
      order: { lastEntryAt: 'DESC' },
    });

    const userMap = await users.getUsers(states.map((state) => state.patronId));

    const now = Date.now();
    const results: any[] = [];
    const staleIds: string[] = [];

    for (const state of states) {
      const user = userMap.get(state.patronId);

      if (!user || user.status === 'deleted') {
        staleIds.push(state.patronId);
        continue;
      }

      const entryTime = state.lastEntryAt ? new Date(state.lastEntryAt).getTime() : 0;
      const hoursInside = (now - entryTime) / (1000 * 60 * 60);
      if (hoursInside > MAX_INSIDE_HOURS) {
        staleIds.push(state.patronId);
        continue;
      }

      if (state.lastEntryCamera && !ACTIVE_CAMERA_IDS.includes(state.lastEntryCamera as any)) {
        continue;
      }

      results.push({
        id: state.patronId,
        patron_id: state.patronId,
        full_name: user.fullName || null,
        fullName: user.fullName || null,
        email: user.email || null,
        student_code: user.studentCode || null,
        studentCode: user.studentCode || null,
        current_status: state.currentStatus,
        currentStatus: state.currentStatus,
        last_entry_at: state.lastEntryAt,
        lastEntryAt: state.lastEntryAt,
        last_entry_camera: state.lastEntryCamera,
        lastEntryCamera: state.lastEntryCamera,
      });
    }

    if (staleIds.length > 0) {
      stateRepo().update(staleIds, { currentStatus: 'outside' }).catch(err => {
        console.error('[AccessService] Stale patron cleanup failed:', err);
      });
    }

    return results;
  }

  /** Thống kê tần suất lượt vào/ra theo từng ngày trong khoảng thời gian chỉ định, mặc định 7 ngày gần nhất. */
  async getFrequency(options?: { days?: number; dateFrom?: string; dateTo?: string }) {
    return statsOps.getFrequency(options);
  }

  /** Tổng hợp số liệu trong ngày: số người đang ở trong thư viện, tổng lượt vào/ra và số lượt spoof/no_match từ Redis. */
  async getStats() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const activeList = await this.getActive();
    const activeCount = activeList.length;

    const entryExitCounts = await logRepo()
      .createQueryBuilder('log')
      .select('log.access_type', 'accessType')
      .addSelect('COUNT(*)', 'count')
      .where('log.access_time >= :today', { today })
      .andWhere('log.camera_id IN (:...cameraIds)', { cameraIds: ACTIVE_CAMERA_IDS })
      .groupBy('log.access_type')
      .getRawMany();

    const todayEntries = Number(entryExitCounts.find(c => c.accessType === 'entry')?.count || 0);
    const todayExits = Number(entryExitCounts.find(c => c.accessType === 'exit')?.count || 0);

    let todaySpoof = 0;
    let todayNoMatch = 0;
    try {
      const counters = await getAccessCounters();
      todaySpoof = counters.spoof;
      todayNoMatch = counters.no_match;
    } catch {
      // fail-open: dashboard counts degrade to zero, audit rows remain in DB
    }

    return {
      active_inside: activeCount,
      activeInside: activeCount,
      today_entries: todayEntries,
      todayEntries,
      today_exits: todayExits,
      todayExits,
      today_total: todayEntries + todayExits,
      todayTotal: todayEntries + todayExits,
      today_spoof: todaySpoof,
      todaySpoof,
      today_no_match: todayNoMatch,
      todayNoMatch,
    };
  }

  /** Lấy trạng thái hiện diện hiện tại của độc giả, tự khởi tạo trạng thái 'outside' nếu chưa có bản ghi. */
  async getStatus(patronId: string) {
    let state = await stateRepo().findOne({ where: { patronId } });
    if (!state) {
      state = stateRepo().create({ patronId, currentStatus: 'outside', lastEntryAt: null, lastEntryCamera: null });
      await stateRepo().save(state);
    }
    return {
      patron_id: patronId,
      current_status: state.currentStatus,
      currentStatus: state.currentStatus,
      last_entry_at: state.lastEntryAt,
      lastEntryAt: state.lastEntryAt,
      last_entry_camera: state.lastEntryCamera,
      lastEntryCamera: state.lastEntryCamera,
    };
  }

  /** Cập nhật thủ công trạng thái hiện diện của độc giả ('inside', 'outside' hoặc 'pending') và trả về trạng thái mới. */
  async setStatus(patronId: string, currentStatus: 'inside' | 'outside' | 'pending', cameraId?: string | null) {
    if (!['inside', 'outside', 'pending'].includes(currentStatus)) {
      throw new HttpError(400, 'Invalid current_status');
    }
    const accessType: AccessType = currentStatus === 'inside' ? 'entry' : 'exit';
    await this.upsertState(patronId, accessType, cameraId || 'manual', new Date());
    return this.getStatus(patronId);
  }

  /** Tìm thiết bị Kiosk đang hoạt động theo mã thiết bị. */
  async findKioskDevice(deviceId: string): Promise<KioskDevice | null> {
    return kioskOps.findKioskDevice(deviceId);
  }

  /** Kiểm tra địa chỉ IP có thuộc một thiết bị Kiosk đang hoạt động hay không. */
  async verifyKioskIp(ip: string): Promise<boolean> {
    return kioskOps.verifyKioskIp(ip);
  }

  /** Ghi nhận độc giả tương tác tại Kiosk và chuyển trạng thái sang 'pending' chờ xác thực, bỏ qua nếu đã ở trong hoặc đang chờ. */
  async recordKioskPresence(patronId: string, studentCode: string, deviceId: string): Promise<any> {
    const state = await this.getStatus(patronId);
    if (state.currentStatus === 'inside' || state.currentStatus === 'pending') {
      return { ...state, message: 'Độc giả đã có mặt trong thư viện hoặc đang xác thực', skipped: true };
    }
    await this.setStatus(patronId, 'pending', 'kiosk');
    return { ...await this.getStatus(patronId), message: 'Đang chờ xác thực', skipped: false };
  }

  /** Xác nhận độc giả đang ở trạng thái 'pending' đã vào thư viện thành công qua bước xác thực khuôn mặt. */
  async confirmEntry(patronId: string): Promise<any> {
    const state = await this.getStatus(patronId);
    if (state.currentStatus !== 'pending') {
      return { ...state, message: 'Trạng thái không phải pending, bỏ qua', skipped: true };
    }
    await this.upsertState(patronId, 'entry', 'face-verify', new Date());
    return { ...await this.getStatus(patronId), message: 'Xác nhận vào thư viện thành công' };
  }

  /** Hoàn tác trạng thái 'pending' về 'outside' khi bước xác thực tại Kiosk thất bại. */
  async revertPending(patronId: string): Promise<any> {
    const state = await this.getStatus(patronId);
    if (state.currentStatus !== 'pending') {
      return { ...state, message: 'Trạng thái không phải pending, bỏ qua', skipped: true };
    }
    await this.upsertState(patronId, 'exit', 'verify-failed', new Date());
    return { ...await this.getStatus(patronId), message: 'Hoàn tác trạng thái pending thành công' };
  }

  /** Đặt lại trạng thái 'outside' hàng loạt cho các độc giả bị kẹt ở trạng thái 'pending' trước mốc thời gian chỉ định. */
  async cleanupExpiredPending(expiredBefore: Date): Promise<{ cleaned: number }> {
    const repo = stateRepo();
    const pending = await repo.find({ where: { currentStatus: 'pending' as any } });
    const expired = pending.filter(s => s.updatedAt < expiredBefore);
    if (expired.length === 0) return { cleaned: 0 };
    // Bulk update instead of N individual upsertState() calls → O(1) DB write
    const expiredIds = expired.map(s => s.patronId);
    await repo.update(expiredIds, { currentStatus: 'outside' });
    return { cleaned: expired.length };
  }

  /** Tạo yêu cầu phê duyệt thủ công tại Kiosk khi nhận diện khuôn mặt thất bại, kèm JWT deviceAuthToken có hiệu lực 5 phút. */
  async createApprovalRequest(input: {
    kioskDeviceId: string;
    patronId?: string | null;
    patronStudentCode?: string | null;
    failImageUrl?: string | null;
    isbns?: string | null;
  }) {
    return kioskOps.createApprovalRequest(input);
  }

  /** Lấy danh sách các yêu cầu phê duyệt Kiosk đang chờ xử lý và chưa hết hạn để hiển thị cho thủ thư. */
  async getPendingApprovalRequests() {
    return kioskOps.getPendingApprovalRequests();
  }

  /** Tra cứu chi tiết trạng thái của một yêu cầu phê duyệt Kiosk theo mã sự kiện. */
  async getApprovalRequest(eventCode: string) {
    return kioskOps.getApprovalRequest(eventCode);
  }

  /** Thủ thư phê duyệt yêu cầu Kiosk đang chờ và còn hạn, chuyển trạng thái sang 'approved'. */
  async approveRequest(eventCode: string, approvedBy: string) {
    return kioskOps.approveRequest(eventCode, approvedBy);
  }

  /** Thủ thư từ chối yêu cầu Kiosk đang chờ và còn hạn, lưu kèm lý do từ chối nếu có. */
  async rejectRequest(eventCode: string, approvedBy: string, reason?: string) {
    return kioskOps.rejectRequest(eventCode, approvedBy, reason);
  }

  /** Tạo mới hoặc cập nhật trạng thái hiện diện vào/ra của độc giả trong DB và phát sự kiện lên RabbitMQ. */
  private async upsertState(patronId: string, accessType: AccessType, cameraId: string, at: Date) {
    let state = await stateRepo().findOne({ where: { patronId } });
    if (!state) {
      state = stateRepo().create({ patronId, currentStatus: 'outside' });
    }
    if (accessType === 'entry') {
      state.currentStatus = 'inside';
      state.lastEntryAt = at;
      state.lastEntryCamera = cameraId;
    } else {
      state.currentStatus = 'outside';
      state.lastExitAt = at;
      state.lastExitCamera = cameraId;
    }
    await stateRepo().save(state);

    const { amqpClient } = require('../clients/AmqpClient');
    amqpClient.publish('user.access.status_changed', {
      patronId,
      currentStatus: state.currentStatus,
      lastEntryAt: state.lastEntryAt ? state.lastEntryAt.toISOString() : null,
      lastEntryCamera: state.lastEntryCamera || null,
      lastExitAt: state.lastExitAt ? state.lastExitAt.toISOString() : null,
      lastExitCamera: state.lastExitCamera || null,
    }).catch((err: any) => console.error('[AMQP] Failed to publish status changed event:', err.message));
  }

  /** Tổng hợp dữ liệu nhận diện (granted, spoof, no_match, độ tin cậy trung bình) theo từng camera cho một ngày và lưu vào bảng tổng hợp ngày. */
  async rollupRecognition(dateStr: string) {
    return statsOps.rollupRecognition(dateStr);
  }

  /** Thống kê số lượt vào, ra và tổng lượt hợp lệ theo từng giờ (0–23h) trong ngày được chọn. */
  async getHourlyStats(dateStr?: string) {
    return statsOps.getHourlyStats(dateStr);
  }

  /** Lấy chuỗi thống kê độ chính xác nhận diện khuôn mặt theo từng ngày, kết hợp dữ liệu tổng hợp quá khứ và log trực tiếp hôm nay. */
  async getRecognitionStats(days = 30) {
    return statsOps.getRecognitionStats(days);
  }
}

export const accessService = new AccessService();
