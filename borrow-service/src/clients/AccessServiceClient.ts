import { config } from '../config';
import { HttpError } from '../../../shared/error-handler';
import { getServiceToken } from '../../../shared/auth';
import { CircuitBreaker } from '../../../shared/utils/circuitBreaker';

const circuit = new CircuitBreaker(5, 60_000);

/** Tạo header xác thực Bearer sử dụng service token nội bộ của borrow-service. */
function getAuthHeaders() {
  return { 'Authorization': `Bearer ${getServiceToken('borrow-service', config.jwtSecret)}` };
}

export interface PatronAccessStatus {
  inside: boolean;
  lastEntryAt: string | null;
  expiresAt: string | null;
  source: 'access-service' | 'user-service' | 'expired' | 'not-found';
  isExpired: boolean;
}

/** Tạm dừng thực thi bất đồng bộ trong khoảng thời gian chỉ định (tính bằng mili-giây) để phục vụ cơ chế thử lại. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const TOUCH_COOLDOWN_MS = 5 * 60 * 1000; // 5 min — avoid DB churn on every in-library action

/** Gửi yêu cầu cập nhật trạng thái ra/vào thư viện (`inside` hoặc `outside`) của độc giả tới access-service. */
export async function setAccessStatus(patronId: string, status: 'inside' | 'outside'): Promise<void> {
  await fetch(`${config.accessServiceUrl}/internal/access/patrons/${patronId}/status`, {
    method: 'POST',
    headers: {
      ...getAuthHeaders(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ current_status: status }),
    signal: AbortSignal.timeout(5000),
  });
}

/**
 * BLF-PRES-01 — refresh a patron's in-library presence so an active session
 * does not expire mid-visit. Best-effort: never throws, never fails the borrow.
 */
export async function touchPatronPresence(patronId: string): Promise<void> {
  try {
    await setAccessStatus(patronId, 'inside');
  } catch (err) {
    console.error('[AccessServiceClient] touchPatronPresence failed:', err);
  }
}

/** Kiểm tra xem đã quá thời gian chờ kể từ lần vào thư viện gần nhất hay chưa để quyết định làm mới trạng thái hiện diện của độc giả. */
export function shouldTouchPresence(lastEntryAt: string | null | undefined, cooldownMs = TOUCH_COOLDOWN_MS): boolean {
  if (!lastEntryAt) return true;
  return Date.now() - new Date(lastEntryAt).getTime() > cooldownMs;
}

/** Truy vấn trạng thái hiện diện hiện tại của độc giả từ user-service làm nguồn dự phòng khi access-service không khả dụng. */
async function getUserStatus(patronId: string): Promise<string | null> {
  try {
    const res = await fetch(`${config.userServiceUrl}/internal/users/${encodeURIComponent(patronId)}`, {
      headers: getAuthHeaders(),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = await res.json() as any;
    return data.currentStatus || data.current_status || null;
  } catch {
    return null;
  }
}

/** Tính thời điểm hết hạn phiên vào thư viện dựa trên `maxEntryHours` và đánh dấu trạng thái hết hạn nếu đã quá giờ. */
function applyExpiry(status: PatronAccessStatus): PatronAccessStatus {
  if (!status.inside || !status.lastEntryAt) return status;

  const lastEntryAtMs = new Date(status.lastEntryAt).getTime();
  const expiresAtMs = lastEntryAtMs + config.maxEntryHours * 60 * 60 * 1000;
  const nowMs = Date.now();
  const isExpired = nowMs >= expiresAtMs;

  if (isExpired) {
    return {
      ...status,
      inside: false,
      expiresAt: new Date(expiresAtMs).toISOString(),
      source: 'expired',
      isExpired: true,
    };
  }

  return {
    ...status,
    expiresAt: new Date(expiresAtMs).toISOString(),
    isExpired: false,
  };
}

/** Chuyển đổi dữ liệu phản hồi từ access-service thành đối tượng trạng thái hiện diện của độc giả kèm kiểm tra hết hạn. */
function buildFromAccessService(data: any): PatronAccessStatus {
  const lastEntryAt = data.lastEntryAt || data.last_entry_at || null;
  const inside = (data.currentStatus || data.current_status) === 'inside';

  return applyExpiry({
    inside,
    lastEntryAt,
    expiresAt: null,
    source: 'access-service',
    isExpired: false,
  });
}

/** Tạo đối tượng trạng thái hiện diện của độc giả dựa trên dữ liệu dự phòng từ user-service. */
async function buildFromUserService(patronId: string): Promise<PatronAccessStatus> {
  const userStatus = await getUserStatus(patronId);
  if (userStatus === 'inside') {
    return {
      inside: true,
      lastEntryAt: null,
      expiresAt: null,
      source: 'user-service',
      isExpired: false,
    };
  }
  return {
    inside: false,
    lastEntryAt: null,
    expiresAt: null,
    source: 'not-found',
    isExpired: false,
  };
}

/** Lấy trạng thái hiện diện của độc giả từ access-service (có circuit breaker và thử lại tối đa 4 lần), tự động dự phòng sang user-service khi lỗi. */
export async function getPatronAccessStatus(patronId: string): Promise<PatronAccessStatus> {
  if (!circuit.canRequest()) {
    return buildFromUserService(patronId);
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`${config.accessServiceUrl}/internal/access/patrons/${patronId}/status`, {
        headers: getAuthHeaders(),
        signal: AbortSignal.timeout(5000),
      });

      if (res.status === 404) {
        circuit.recordSuccess();
        return buildFromUserService(patronId);
      }

      if (res.ok) {
        circuit.recordSuccess();
        const data = await res.json() as any;
        return buildFromAccessService(data);
      }

      if (res.status >= 500) {
        circuit.recordFailure();
      } else {
        circuit.recordSuccess();
        return buildFromUserService(patronId);
      }

      if (attempt < 3) {
        await sleep(1000 * Math.pow(2, attempt));
        continue;
      }
    } catch (error) {
      circuit.recordFailure();
      if (attempt < 3) {
        await sleep(1000 * Math.pow(2, attempt));
        continue;
      }
    }
  }

  return buildFromUserService(patronId);
}

/** Lấy trực tiếp trạng thái hiện diện của độc giả từ access-service kèm áp dụng thời hạn phiên, dự phòng sang user-service nếu lỗi hoặc không tìm thấy. */
export async function getPatronRawAccessStatus(patronId: string): Promise<PatronAccessStatus> {
  if (!circuit.canRequest()) {
    return buildFromUserService(patronId);
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`${config.accessServiceUrl}/internal/access/patrons/${patronId}/status`, {
        headers: getAuthHeaders(),
        signal: AbortSignal.timeout(5000),
      });

      if (res.status === 404) {
        circuit.recordSuccess();
        return buildFromUserService(patronId);
      }

      if (res.ok) {
        circuit.recordSuccess();
        const data = await res.json() as any;
        const lastEntryAt = data.lastEntryAt || data.last_entry_at || null;
        const inside = (data.currentStatus || data.current_status) === 'inside';
        return applyExpiry({
          inside,
          lastEntryAt,
          expiresAt: null,
          source: 'access-service',
          isExpired: false,
        });
      }

      if (res.status >= 500) {
        circuit.recordFailure();
      } else {
        circuit.recordSuccess();
        return buildFromUserService(patronId);
      }

      if (attempt < 3) {
        await sleep(1000 * Math.pow(2, attempt));
        continue;
      }
    } catch (error) {
      circuit.recordFailure();
      if (attempt < 3) {
        await sleep(1000 * Math.pow(2, attempt));
        continue;
      }
    }
  }

  return buildFromUserService(patronId);
}

/** Xác minh độc giả có đang ở trong thư viện và còn hạn phiên hay không; đồng bộ trạng thái sang access-service nếu cần hoặc ném lỗi 503 khi mất kết nối. */
export async function isPatronInside(patronId: string): Promise<boolean> {
  if (!circuit.canRequest()) {
    const userStatus = await getUserStatus(patronId);
    if (userStatus === 'inside') return true;
    throw new HttpError(503, 'access-service is temporarily unavailable');
  }

  try {
    const status = await getPatronAccessStatus(patronId);

    if (status.inside) {
      if (status.isExpired) return false;

      if (status.source === 'user-service') {
        await setAccessStatus(patronId, 'inside').catch(err => {
          console.error('[AccessServiceClient] Failed to set access status:', err);
          throw new Error(`Failed to update access status for patron ${patronId}`);
        });
      }
      return true;
    }

    if (status.source === 'user-service') {
      return false;
    }

    const userStatus = await getUserStatus(patronId);
    if (userStatus === 'inside') {
      await setAccessStatus(patronId, 'inside').catch(err => {
        console.error('[AccessServiceClient] Failed to set access status:', err);
        throw new Error(`Failed to update access status for patron ${patronId}`);
      });
      return true;
    }
    return false;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    circuit.recordFailure();
    const userStatus = await getUserStatus(patronId);
    if (userStatus === 'inside') return true;
    throw new HttpError(503, 'Cannot reach access-service');
  }
}