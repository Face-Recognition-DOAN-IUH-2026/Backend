import crypto from 'crypto';
import Redis from 'ioredis';
import { config } from '../config';
import { amqpClient } from '../clients/AmqpClient';

/** Xử lý tác vụ sign payload (RedisService). */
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

  /** Khởi tạo instance RedisService. */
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

  /** Phát sự kiện user deleted (RedisService). */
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

  /** Phát sự kiện user updated (RedisService). */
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

  /** Thiết lập password reset code (RedisService). */
  async setPasswordResetCode(email: string, code: string): Promise<void> {
    const key = `reset_code:${email.toLowerCase()}`;
    await this.client.set(key, code, 'EX', 15 * 60); // 15 mins
  }

  /** Lấy thông tin password reset code (RedisService). */
  async getPasswordResetCode(email: string): Promise<string | null> {
    const key = `reset_code:${email.toLowerCase()}`;
    return await this.client.get(key);
  }

  /** Xóa password reset code (RedisService). */
  async deletePasswordResetCode(email: string): Promise<void> {
    const key = `reset_code:${email.toLowerCase()}`;
    await this.client.del(key);
  }

  /** Thiết lập email verification code (RedisService). */
  async setEmailVerificationCode(email: string, code: string): Promise<void> {
    const key = `verify_code:${email.toLowerCase()}`;
    await this.client.set(key, code, 'EX', 5 * 60); // 5 minutes
  }

  /** Lấy thông tin email verification code (RedisService). */
  async getEmailVerificationCode(email: string): Promise<string | null> {
    const key = `verify_code:${email.toLowerCase()}`;
    return await this.client.get(key);
  }

  /** Xóa email verification code (RedisService). */
  async deleteEmailVerificationCode(email: string): Promise<void> {
    const key = `verify_code:${email.toLowerCase()}`;
    await this.client.del(key);
  }

  /** Thiết lập password change otp (RedisService). */
  async setPasswordChangeOtp(userId: string, code: string, pendingNewHash?: string): Promise<void> {
    const codeKey = `pwd_change_otp:${userId}`;
    await this.client.set(codeKey, code, 'EX', 10 * 60); // 10 minutes
    if (pendingNewHash) {
      const hashKey = `pwd_change_hash:${userId}`;
      await this.client.set(hashKey, pendingNewHash, 'EX', 10 * 60);
    }
  }

  /** Lấy thông tin password change otp (RedisService). */
  async getPasswordChangeOtp(userId: string): Promise<string | null> {
    const key = `pwd_change_otp:${userId}`;
    return await this.client.get(key);
  }

  /** Lấy thông tin pending password hash (RedisService). */
  async getPendingPasswordHash(userId: string): Promise<string | null> {
    const key = `pwd_change_hash:${userId}`;
    return await this.client.get(key);
  }

  /** Xóa password change otp (RedisService). */
  async deletePasswordChangeOtp(userId: string): Promise<void> {
    await this.client.del(`pwd_change_otp:${userId}`);
    await this.client.del(`pwd_change_hash:${userId}`);
  }

  /** Ghi nhận failed password attempt (RedisService). */
  async recordFailedPasswordAttempt(userId: string): Promise<number> {
    const key = `pwd_fail_count:${userId}`;
    const count = await this.client.incr(key);
    if (count === 1) {
      await this.client.expire(key, 15 * 60); // 15 mins lock window
    }
    return count;
  }

  /** Lấy thông tin failed password attempts (RedisService). */
  async getFailedPasswordAttempts(userId: string): Promise<number> {
    const key = `pwd_fail_count:${userId}`;
    const val = await this.client.get(key);
    return val ? parseInt(val, 10) : 0;
  }

  /** Xử lý tác vụ clear failed password attempts (RedisService). */
  async clearFailedPasswordAttempts(userId: string): Promise<void> {
    const key = `pwd_fail_count:${userId}`;
    await this.client.del(key);
  }

  /** Xử lý tác vụ cache face status (RedisService). */
  async cacheFaceStatus(userId: string, enrolled: boolean): Promise<void> {
    const key = `face_status:${userId}`;
    await this.client.setex(key, 3600, JSON.stringify(enrolled));
  }

  /** Lấy thông tin face status (RedisService). */
  async getFaceStatus(userId: string): Promise<boolean | null> {
    const key = `face_status:${userId}`;
    const val = await this.client.get(key);
    if (val === null) return null;
    return JSON.parse(val);
  }

  /** Xử lý tác vụ invalidate face status (RedisService). */
  async invalidateFaceStatus(userId: string): Promise<void> {
    const key = `face_status:${userId}`;
    await this.client.del(key);
  }

  /** Kiểm tra rate limit (RedisService). */
  async checkRateLimit(key: string, limit: number, windowSeconds: number): Promise<boolean> {
    const current = await this.client.incr(key);
    if (current === 1) {
      await this.client.expire(key, windowSeconds);
    }
    return current <= limit;
  }

  /** Xử lý tác vụ increment failed attempt (RedisService). */
  async incrementFailedAttempt(key: string, windowSeconds: number): Promise<number> {
    const current = await this.client.incr(key);
    if (current === 1) {
      await this.client.expire(key, windowSeconds);
    }
    return current;
  }

  /** Xóa failed attempt (RedisService). */
  async deleteFailedAttempt(key: string): Promise<void> {
    await this.client.del(key);
  }
}

/** Xác thực user deleted event (RedisService). */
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
