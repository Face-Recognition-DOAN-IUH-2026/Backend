import crypto from 'crypto';
import Redis from 'ioredis';
import { config } from '../config';
import { amqpClient } from '../clients/AmqpClient';

/** Tạo chữ ký HMAC-SHA256 cho payload sự kiện bằng khóa bí mật nội bộ. */
function signPayload(payload: object, secret: string): string {
  const body = JSON.stringify(payload);
  return crypto.createHmac('sha256', secret).update(body).digest('hex');
}

export interface UserDeletedEvent {
  event: 'USER_DELETED';
  user_id: string;
  email: string;
  timestamp: string;
  signature: string;
}

export interface UserUpdatedEvent {
  event: 'USER_UPDATED';
  user_id: string;
  email: string;
  timestamp: string;
  signature: string;
}

const EXCHANGE = 'user.events.fanout';

export class RedisService {
  private client: Redis;

  /** Khởi tạo kết nối Redis client với cấu hình thử lại và lắng nghe sự kiện kết nối. */
  constructor() {
    this.client = new Redis(config.redisUrl, {
      retryStrategy: (times) => Math.min(times * 50, 2000),
      maxRetriesPerRequest: 3,
    });

    this.client.on('error', (err) => {
      console.error('Redis connection error:', err);
    });

    this.client.on('connect', () => {
      console.log('Redis connected');
    });
  }

  /** Phát sự kiện xóa người dùng kèm chữ ký xác thực qua RabbitMQ fanout exchange. */
  async publishUserDeleted(userId: string, email: string): Promise<void> {
    try {
      const body = {
        event: 'USER_DELETED' as const,
        user_id: userId,
        email,
        timestamp: new Date().toISOString(),
      };
      const signature = signPayload(body, config.serviceJwtSecret);
      const message: UserDeletedEvent = { ...body, signature };

      await amqpClient.publishFanout(EXCHANGE, message);
    } catch (e) {
      console.warn('RabbitMQ publish failed, face cleanup may be delayed:', e);
    }
  }

  /** Phát sự kiện cập nhật thông tin người dùng kèm chữ ký xác thực qua RabbitMQ fanout exchange. */
  async publishUserUpdated(userId: string, email: string): Promise<void> {
    try {
      const body = {
        event: 'USER_UPDATED' as const,
        user_id: userId,
        email,
        timestamp: new Date().toISOString(),
      };
      const signature = signPayload(body, config.serviceJwtSecret);
      const message: UserUpdatedEvent = { ...body, signature };

      await amqpClient.publishFanout(EXCHANGE, message);
    } catch (e) {
      console.warn('RabbitMQ publish failed, user update notification may be delayed:', e);
    }
  }

  /** Lưu mã đặt lại mật khẩu theo email vào Redis với thời hạn 15 phút. */
  async setPasswordResetCode(email: string, code: string): Promise<void> {
    const key = `reset_code:${email.toLowerCase()}`;
    await this.client.set(key, code, 'EX', 15 * 60); // 15 mins
  }

  /** Lấy mã đặt lại mật khẩu đang lưu trong Redis theo email. */
  async getPasswordResetCode(email: string): Promise<string | null> {
    const key = `reset_code:${email.toLowerCase()}`;
    return await this.client.get(key);
  }

  /** Xóa mã đặt lại mật khẩu khỏi Redis sau khi đã sử dụng. */
  async deletePasswordResetCode(email: string): Promise<void> {
    const key = `reset_code:${email.toLowerCase()}`;
    await this.client.del(key);
  }

  /** Lưu mã xác thực email vào Redis với thời hạn 5 phút. */
  async setEmailVerificationCode(email: string, code: string): Promise<void> {
    const key = `verify_code:${email.toLowerCase()}`;
    await this.client.set(key, code, 'EX', 5 * 60); // 5 minutes
  }

  /** Lấy mã xác thực email đang lưu trong Redis theo địa chỉ email. */
  async getEmailVerificationCode(email: string): Promise<string | null> {
    const key = `verify_code:${email.toLowerCase()}`;
    return await this.client.get(key);
  }

  /** Xóa mã xác thực email khỏi Redis. */
  async deleteEmailVerificationCode(email: string): Promise<void> {
    const key = `verify_code:${email.toLowerCase()}`;
    await this.client.del(key);
  }

  /** Lưu mã OTP đổi mật khẩu và bản băm mật khẩu mới (nếu có) vào Redis trong 10 phút. */
  async setPasswordChangeOtp(userId: string, code: string, pendingNewHash?: string): Promise<void> {
    const codeKey = `pwd_change_otp:${userId}`;
    await this.client.set(codeKey, code, 'EX', 10 * 60); // 10 minutes
    if (pendingNewHash) {
      const hashKey = `pwd_change_hash:${userId}`;
      await this.client.set(hashKey, pendingNewHash, 'EX', 10 * 60);
    }
  }

  /** Lấy mã OTP đổi mật khẩu của người dùng từ Redis. */
  async getPasswordChangeOtp(userId: string): Promise<string | null> {
    const key = `pwd_change_otp:${userId}`;
    return await this.client.get(key);
  }

  /** Lấy bản băm mật khẩu mới đang chờ xác nhận OTP của người dùng từ Redis. */
  async getPendingPasswordHash(userId: string): Promise<string | null> {
    const key = `pwd_change_hash:${userId}`;
    return await this.client.get(key);
  }

  /** Xóa mã OTP đổi mật khẩu và bản băm mật khẩu chờ xác nhận khỏi Redis. */
  async deletePasswordChangeOtp(userId: string): Promise<void> {
    await this.client.del(`pwd_change_otp:${userId}`);
    await this.client.del(`pwd_change_hash:${userId}`);
  }

  /** Tăng bộ đếm số lần nhập sai mật khẩu của người dùng và đặt thời hạn khóa 15 phút ở lần đầu. */
  async recordFailedPasswordAttempt(userId: string): Promise<number> {
    const key = `pwd_fail_count:${userId}`;
    const count = await this.client.incr(key);
    if (count === 1) {
      await this.client.expire(key, 15 * 60); // 15 mins lock window
    }
    return count;
  }

  /** Lấy số lần người dùng đã nhập sai mật khẩu trong cửa sổ thời gian hiện tại. */
  async getFailedPasswordAttempts(userId: string): Promise<number> {
    const key = `pwd_fail_count:${userId}`;
    const val = await this.client.get(key);
    return val ? parseInt(val, 10) : 0;
  }

  /** Xóa bộ đếm số lần nhập sai mật khẩu của người dùng khỏi Redis. */
  async clearFailedPasswordAttempts(userId: string): Promise<void> {
    const key = `pwd_fail_count:${userId}`;
    await this.client.del(key);
  }

  /** Lưu trạng thái đã đăng ký khuôn mặt của người dùng vào Redis cache trong 1 giờ. */
  async cacheFaceStatus(userId: string, enrolled: boolean): Promise<void> {
    const key = `face_status:${userId}`;
    await this.client.setex(key, 3600, JSON.stringify(enrolled));
  }

  /** Lấy trạng thái đăng ký khuôn mặt của người dùng từ Redis cache. */
  async getFaceStatus(userId: string): Promise<boolean | null> {
    const key = `face_status:${userId}`;
    const val = await this.client.get(key);
    if (val === null) return null;
    return JSON.parse(val);
  }

  /** Xóa cache trạng thái đăng ký khuôn mặt của người dùng khỏi Redis. */
  async invalidateFaceStatus(userId: string): Promise<void> {
    const key = `face_status:${userId}`;
    await this.client.del(key);
  }

  /** Kiểm tra và cập nhật bộ đếm giới hạn tần suất (rate limit) theo khóa và cửa sổ thời gian. */
  async checkRateLimit(key: string, limit: number, windowSeconds: number): Promise<boolean> {
    const current = await this.client.incr(key);
    if (current === 1) {
      await this.client.expire(key, windowSeconds);
    }
    return current <= limit;
  }

  /** Tăng bộ đếm số lần thử thất bại theo khóa tùy chỉnh và đặt thời hạn hết hạn ở lần đầu. */
  async incrementFailedAttempt(key: string, windowSeconds: number): Promise<number> {
    const current = await this.client.incr(key);
    if (current === 1) {
      await this.client.expire(key, windowSeconds);
    }
    return current;
  }

  /** Xóa khóa đếm số lần thử thất bại khỏi Redis. */
  async deleteFailedAttempt(key: string): Promise<void> {
    await this.client.del(key);
  }

  /** Đưa một JWT (access hoặc refresh token) vào danh sách đen trên Redis với TTL bằng thời gian sống còn lại. */
  async blacklistToken(token: string, ttlSeconds: number): Promise<void> {
    if (!token || ttlSeconds <= 0) return;
    try {
      const hash = crypto.createHash('sha256').update(token).digest('hex');
      await this.client.set(`auth:blacklist:${hash}`, '1', 'EX', Math.ceil(ttlSeconds));
    } catch (err) {
      console.warn('[RedisService] Failed to blacklist token:', err);
    }
  }

  /** Kiểm tra JWT đã bị thu hồi (có mặt trong danh sách đen trên Redis) hay chưa; fail-open nếu Redis gặp lỗi. */
  async isTokenBlacklisted(token: string): Promise<boolean> {
    if (!token) return false;
    try {
      const hash = crypto.createHash('sha256').update(token).digest('hex');
      const val = await this.client.get(`auth:blacklist:${hash}`);
      return val !== null;
    } catch {
      return false;
    }
  }

  /** Thu hồi toàn bộ token được cấp trước thời điểm hiện tại của người dùng (khi đổi mật khẩu, khóa hoặc xóa tài khoản). */
  async revokeUserTokens(userId: string, ttlSeconds = 30 * 24 * 60 * 60): Promise<void> {
    if (!userId) return;
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      await this.client.set(`auth:revoked_before:${userId}`, String(nowSec), 'EX', ttlSeconds);
    } catch (err) {
      console.warn('[RedisService] Failed to revoke user tokens:', err);
    }
  }

  /** Kiểm tra token của người dùng có bị thu hồi theo mốc thời gian cấp (`iat`) hay không. */
  async isUserTokenRevoked(userId: string, tokenIat?: number): Promise<boolean> {
    if (!userId || !tokenIat) return false;
    try {
      const val = await this.client.get(`auth:revoked_before:${userId}`);
      if (!val) return false;
      const revokedBefore = parseInt(val, 10);
      return Number.isFinite(revokedBefore) && tokenIat <= revokedBefore;
    } catch {
      return false;
    }
  }
}

/** Xác thực chữ ký HMAC-SHA256 của sự kiện xóa người dùng bằng so sánh an toàn thời gian hằng số. */
export function verifyUserDeletedEvent(
  message: UserDeletedEvent,
  secret: string,
): boolean {
  const { signature, ...rest } = message;
  const expected = signPayload(rest, secret);
  try {
    return crypto.timingSafeEqual(
      Buffer.from(signature, 'hex'),
      Buffer.from(expected, 'hex'),
    );
  } catch {
    return false;
  }
}
