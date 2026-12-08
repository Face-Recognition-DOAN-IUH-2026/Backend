import { config } from '../config';
import { getServiceToken } from '../../../shared/auth';
import { CircuitBreaker } from '../../../shared/utils/circuitBreaker';

interface RequestOptions {
  method?: string;
  body?: any;
  timeout?: number;
}

export const accessCircuit = new CircuitBreaker(3, 30_000);

/** Xử lý tác vụ request (AccessServiceClient). */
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
  /** Lấy thông tin daily stats (AccessServiceClient). */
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

  /** Lấy thông tin patron status (AccessServiceClient). */
  async getPatronStatus(patronId: string): Promise<string> {
    try {
      const result = await request(`${config.accessServiceUrl}/internal/access/patrons/${encodeURIComponent(patronId)}/status`);
      return result.currentStatus || result.current_status || 'outside';
    } catch {
      return 'outside';
    }
  },

  /** Thiết lập patron status (AccessServiceClient). */
  async setPatronStatus(patronId: string, status: 'inside' | 'outside', cameraId?: string): Promise<void> {
    await request(`${config.accessServiceUrl}/internal/access/patrons/${encodeURIComponent(patronId)}/status`, {
      method: 'POST',
      body: { current_status: status, camera_id: cameraId || 'manual' },
    });
  },
};
