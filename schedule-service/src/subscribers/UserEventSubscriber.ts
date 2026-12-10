import crypto from 'crypto';
import { config } from '../config';
import { AppDataSource } from '../data-source';
import { amqpClient } from '../clients/AmqpClient';

interface UserDeletedMessage {
  event: 'USER_DELETED';
  user_id: string;
  email: string;
  timestamp: string;
  signature: string;
}

/** Tạo chữ ký HMAC-SHA256 dạng hex cho payload sự kiện bằng khóa bí mật dùng chung giữa các service. */
function signPayload(payload: object, secret: string): string {
  return crypto.createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex');
}

/** Kiểm tra tính hợp lệ của chữ ký HMAC trên thông điệp xóa người dùng bằng so sánh an toàn theo thời gian hằng. */
function verifySignature(msg: UserDeletedMessage): boolean {
  const { signature, ...rest } = msg;
  const expected = signPayload(rest, config.serviceJwtSecret);
  try {
    return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

const CLEANUP_QUERIES = [
  `DELETE FROM staff_attendance WHERE staff_id = :uid`,
  `DELETE FROM staff_schedules WHERE staff_id = :uid OR assigned_by = :uid`,
  `DELETE FROM staff_schedule_templates WHERE staff_id = :uid`,
  `DELETE FROM schedule_audit_logs WHERE actor_id = :uid`,
];

/** Kết nối RabbitMQ và đăng ký lắng nghe sự kiện USER_DELETED để xóa dữ liệu chấm công, lịch trực và nhật ký của người dùng. */
export async function startUserEventSubscriber(): Promise<void> {
  try {
    await amqpClient.connect();
    await amqpClient.subscribeFanoutReliable('user.events.fanout', async (payload: any) => {
      try {
        const msg: UserDeletedMessage = payload;
        if (msg.event !== 'USER_DELETED') return;

        if (!verifySignature(msg)) {
          console.warn('[UserEventSubscriber] Invalid signature, ignoring event');
          return;
        }

        console.log(`[UserEventSubscriber] Processing USER_DELETED for ${msg.user_id}`);

        const queryRunner = AppDataSource.createQueryRunner();
        await queryRunner.connect();
        try {
          let totalDeleted = 0;
          for (const sql of CLEANUP_QUERIES) {
            const result = await queryRunner.query(sql, [msg.user_id]);
            totalDeleted += result.rowCount ?? 0;
          }
          console.log(`[UserEventSubscriber] Cleaned ${totalDeleted} schedule records for user ${msg.user_id}`);
        } finally {
          await queryRunner.release();
        }
      } catch (e) {
        console.error('[UserEventSubscriber] Error processing event:', e);
        throw e;
      }
    }, 'user.events.fanout.schedule-service');
    console.log('[UserEventSubscriber] Subscribed to user.events.fanout');
  } catch (err: any) {
    console.error('[UserEventSubscriber] RabbitMQ connection failed:', err.message);
  }
}
