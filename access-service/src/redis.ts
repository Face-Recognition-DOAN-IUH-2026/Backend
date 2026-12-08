import Redis from 'ioredis';
import { config } from './config';
import { ACTIVE_CAMERA_IDS } from './contracts';

let redisClient: Redis | null = null;

/** Khởi tạo (hoặc tái sử dụng) kết nối Redis singleton với cơ chế retry backoff. */
export function getRedisClient(): Redis {
  if (!redisClient) {
    redisClient = new Redis(config.redisUrl, {
      maxRetriesPerRequest: 3,
      /** Tính thời gian chờ (ms) trước khi thử kết nối lại Redis, tăng tuyến tính tối đa 2000ms. */
      retryStrategy(times: number) {
        const delay = Math.min(times * 50, 2000);
        return delay;
      },
    });

    redisClient.on('error', (err) => {
      console.error('[Redis] Connection error:', err.message);
    });

    redisClient.on('connect', () => {
      console.log('[Redis] Connected');
    });
  }
  return redisClient;
}

/** Lưu tạm dữ liệu ảnh frame vào Redis với thời gian hết hạn mặc định là 5 giây. */
export async function storeFrame(frameId: string, imageData: Buffer, ttlSeconds: number = 5): Promise<void> {
  const client = getRedisClient();
  const key = `temp_frame:${frameId}`;
  await client.setex(key, ttlSeconds, imageData);
}

/** Đọc dữ liệu ảnh frame tạm từ Redis theo mã frame, trả về Buffer hoặc null nếu đã hết hạn. */
export async function getFrame(frameId: string): Promise<Buffer | null> {
  const client = getRedisClient();
  const key = `temp_frame:${frameId}`;
  const data = await client.get(key);
  return data ? Buffer.from(data) : null;
}

/** Xóa dữ liệu ảnh frame tạm khỏi Redis theo mã frame. */
export async function deleteFrame(frameId: string): Promise<void> {
  const client = getRedisClient();
  const key = `temp_frame:${frameId}`;
  await client.del(key);
}

export const ACCESS_COUNTER_TTL_SECONDS = 48 * 3600;

/** Tạo chuỗi ngày dạng YYYY-MM-DD dùng làm bucket cho bộ đếm sự kiện truy cập trong Redis. */
export function accessCounterDateBucket(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Tạo Redis key cho bộ đếm sự kiện truy cập theo ngày, mã camera và trạng thái. */
export function accessCounterKey(dateBucket: string, cameraId: string, status: string): string {
  return `access:counters:${dateBucket}:${cameraId}:${status}`;
}

/** Tăng bộ đếm sự kiện truy cập (spoof/no_match) trong Redis và gia hạn TTL 48 giờ. */
export async function incrementAccessCounter(input: {
  dateBucket?: string;
  cameraId: string;
  status: string;
}): Promise<number> {
  const client = getRedisClient();
  const key = accessCounterKey(input.dateBucket || accessCounterDateBucket(), input.cameraId, input.status);
  const count = await client.incr(key);
  await client.expire(key, ACCESS_COUNTER_TTL_SECONDS);
  return count;
}

/** Tổng hợp số lượt giả mạo (spoof) và không khớp khuôn mặt (no_match) trên tất cả camera trong ngày từ Redis. */
export async function getAccessCounters(dateBucket?: string): Promise<{ spoof: number; no_match: number }> {
  const client = getRedisClient();
  const day = dateBucket || accessCounterDateBucket();
  let spoof = 0;
  let noMatch = 0;
  for (const cameraId of ACTIVE_CAMERA_IDS) {
    const [spoofRaw, noMatchRaw] = await client.mget(
      accessCounterKey(day, cameraId, 'spoof'),
      accessCounterKey(day, cameraId, 'no_match'),
    );
    spoof += Number(spoofRaw || 0);
    noMatch += Number(noMatchRaw || 0);
  }
  return { spoof, no_match: noMatch };
}
