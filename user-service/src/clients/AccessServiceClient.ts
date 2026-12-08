import { config } from '../config';
import { getServiceToken } from '../../../shared/auth';
import { CircuitBreaker } from '../../../shared/utils/circuitBreaker';

interface RequestOptions {
  method?: string;
  body?: any;
  timeout?: number;
}

export const accessCircuit = new CircuitBreaker(3, 30_000);

/** Gửi yêu cầu HTTP nội bộ tới access-service kèm service token, timeout và cơ chế circuit breaker. */
async function request(url: string, options: RequestOptions = {}): Promise<any> {
  if (!accessCircuit.canRequest()) {
    throw new Error('Access-service temporarily unavailable');
  }
  const { method = 'GET', body, timeout = 5000 } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getServiceToken('user-service', config.jwtSecret)}`,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${text}`);
    }
    accessCircuit.recordSuccess();
    return res.json();
  } catch (error) {
    clearTimeout(timer);
    accessCircuit.recordFailure();
    throw error;
  }
}

export const accessServiceClient = {
  /** Lấy thống kê ra/vào thư viện trong ngày từ access-service gồm số người đang ở trong, lượt vào và lượt ra. */
  async getDailyStats(): Promise<{
    active_inside: number;
    today_entries: number;
    today_exits: number;
  }> {
    const result = await request(`${config.accessServiceUrl}/internal/access/stats`);
    return {
      active_inside: result.active_inside ?? result.activeInside ?? 0,
      today_entries: result.today_entries || result.todayEntries || 0,
      today_exits: result.today_exits || result.todayExits || 0,
    };
  },

  /** Lấy trạng thái hiện tại của bạn đọc trong thư viện ('inside' hoặc 'outside'), mặc định trả về 'outside' nếu lỗi. */
  async getPatronStatus(patronId: string): Promise<string> {
    try {
      const result = await request(`${config.accessServiceUrl}/internal/access/patrons/${encodeURIComponent(patronId)}/status`);
      return result.currentStatus || result.current_status || 'outside';
    } catch {
      return 'outside';
    }
  },

  /** Cập nhật trạng thái hiện diện ('inside' hoặc 'outside') của bạn đọc sang access-service kèm mã camera. */
  async setPatronStatus(patronId: string, status: 'inside' | 'outside', cameraId?: string): Promise<void> {
    await request(`${config.accessServiceUrl}/internal/access/patrons/${encodeURIComponent(patronId)}/status`, {
      method: 'POST',
      body: { current_status: status, camera_id: cameraId || 'manual' },
    });
  },
};
