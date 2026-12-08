import { config } from '../config';
import { NotFoundError, ServiceUnavailableError } from '../errors';
import { getServiceToken } from '../../../shared/auth';
import { CircuitBreaker } from '../../../shared/utils/circuitBreaker';
import { retryWithBackoff } from '../../../shared/utils/retryWithBackoff';

export interface StaffUser {
  id: string;
  fullName: string | null;
  email: string;
  role: string;
  status: string;
}

const circuit = new CircuitBreaker(5, 30_000);

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const CACHE_TTL_MS = 60_000; // 60 seconds

export class UserServiceClient {
  private cache = new Map<string, CacheEntry<any>>();

  /** Đọc dữ liệu từ bộ nhớ đệm cục bộ theo khóa và tự động xóa nếu mục lưu trữ đã quá hạn TTL. */
  private getFromCache<T>(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    return entry.data as T;
  }

  /** Lưu dữ liệu vào bộ nhớ đệm cục bộ kèm thời gian hết hạn TTL mặc định 60 giây. */
  private setInCache<T>(key: string, data: T, ttlMs = CACHE_TTL_MS): void {
    this.cache.set(key, {
      data,
      expiresAt: Date.now() + ttlMs,
    });
  }

  /** Gửi yêu cầu HTTP GET tới user-service kèm token nội bộ, áp dụng cache, circuit breaker và retry khi gặp lỗi tạm thời. */
  private async getJson<T>(path: string): Promise<T> {
    const cached = this.getFromCache<T>(path);
    if (cached !== undefined) {
      return cached;
    }

    if (!circuit.canRequest()) {
      console.error(`[UserServiceClient] Circuit breaker OPEN for ${path}`);
      throw new ServiceUnavailableError('user-service is temporarily unavailable');
    }

    try {
      const data = await retryWithBackoff(async () => {
        const url = `${config.userServiceUrl}${path}`;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        try {
          console.log(`[UserServiceClient] GET ${url}`);
          const start = Date.now();
          const response = await fetch(url, {
            headers: { 'Authorization': `Bearer ${getServiceToken('schedule-service', config.jwtSecret)}` },
            signal: controller.signal,
          });
          clearTimeout(timeout);
          console.log(`[UserServiceClient] ${response.status} ${url} (${Date.now() - start}ms)`);
          if (response.status === 404) return null as T;
          if (response.status >= 500) {
            circuit.recordFailure();
            throw new Error(`user-service responded ${response.status}`);
          }
          if (!response.ok) throw new Error(`user-service responded ${response.status}`);
          circuit.recordSuccess();
          return await response.json() as T;
        } catch (err) {
          clearTimeout(timeout);
          console.error(`[UserServiceClient] ERROR ${url}: ${(err as Error).name}: ${(err as Error).message}`);
          throw err;
        }
      }, 2, 500);

      if (data !== undefined && data !== null) {
        this.setInCache(path, data);
      }
      return data;
    } catch (err) {
      throw new ServiceUnavailableError(`Cannot reach user-service: ${String(err)}`);
    }
  }

  /** Lấy thông tin chi tiết một nhân viên từ user-service theo ID, trả về null nếu không tìm thấy. */
  async getStaff(id: string): Promise<StaffUser | null> {
    return this.getJson<StaffUser | null>(`/internal/users/${id}`);
  }

  /** Lấy danh sách nhân viên (tất cả hoặc lọc theo tập ID), ưu tiên phục vụ từ cache và cập nhật cache từng nhân viên. */
  async listStaff(ids?: string[]): Promise<StaffUser[]> {
    // If we have cached the full list of staff, serve any ids query directly from cache
    const fullStaffList = this.getFromCache<StaffUser[]>('/internal/staff');
    if (fullStaffList && ids?.length) {
      const idSet = new Set(ids);
      return fullStaffList.filter((s) => idSet.has(s.id));
    }
    const query = ids?.length ? `?ids=${encodeURIComponent(ids.join(','))}` : '';
    const result = await this.getJson<StaffUser[]>(`/internal/staff${query}`);
    if (!ids?.length && result) {
      for (const staff of result) {
        this.setInCache(`/internal/users/${staff.id}`, staff);
      }
    }
    return result;
  }

  /** Xác thực người dùng theo ID là nhân viên đang hoạt động (không phải patron/user), ném NotFoundError nếu không hợp lệ. */
  async requireActiveStaff(id: string): Promise<StaffUser> {
    const user = await this.getStaff(id);
    if (!user || ['patron', 'user'].includes((user.role || '').toLowerCase()) || user.status !== 'active') {
      throw new NotFoundError('Staff not found or inactive');
    }
    return user;
  }
}
