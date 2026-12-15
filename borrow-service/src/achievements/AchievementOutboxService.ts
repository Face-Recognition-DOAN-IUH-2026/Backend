import { LessThanOrEqual } from 'typeorm';
import { AppDataSource } from '../data-source';
import { AchievementOutbox } from '../entities/AchievementOutbox';
import { processBookReturnedEvent, processNightReadingSessionEvent } from './AchievementProcessor';
import { BookReturnedEventPayload, ReadingSessionEventPayload } from './types';

let workerTimer: NodeJS.Timeout | null = null;
let isDraining = false;

/** Đưa sự kiện thành tựu vào Transactional Outbox (chống mất và chống trùng). */
export async function enqueueAchievementOutbox(
  eventId: string,
  eventType: 'BOOK_RETURNED' | 'READING_SESSION_LOGGED',
  payload: Record<string, any>,
): Promise<void> {
  try {
    const repo = AppDataSource.getRepository(AchievementOutbox);
    const existing = await repo.findOne({ where: { eventId } });
    if (existing) return;

    await repo.save(
      repo.create({
        eventId,
        eventType,
        payload,
        status: 'PENDING',
        retryCount: 0,
        nextRetryAt: new Date(),
      }),
    );
  } catch (err: any) {
    // Ignore duplicate key races safely
    if (err?.code !== '23505') {
      console.warn('[AchievementOutbox] enqueue warning:', err?.message || err);
    }
  }
}

/** Rút và xử lý các bản ghi PENDING trong achievement_outbox. */
export async function drainAchievementOutbox(batchSize = 20): Promise<number> {
  if (isDraining || !AppDataSource.isInitialized) return 0;
  isDraining = true;
  let processed = 0;

  try {
    const repo = AppDataSource.getRepository(AchievementOutbox);
    const pending = await repo.find({
      where: {
        status: 'PENDING',
        nextRetryAt: LessThanOrEqual(new Date()),
      },
      order: { createdAt: 'ASC' },
      take: batchSize,
    });

    for (const item of pending) {
      try {
        if (item.eventType === 'BOOK_RETURNED') {
          await processBookReturnedEvent(item.payload as BookReturnedEventPayload);
        } else if (item.eventType === 'READING_SESSION_LOGGED') {
          await processNightReadingSessionEvent(item.payload as ReadingSessionEventPayload);
        }
        item.status = 'PROCESSED';
        item.processedAt = new Date();
        item.lastError = null;
        await repo.save(item);
        processed += 1;
      } catch (err: any) {
        const nextRetryCount = (item.retryCount || 0) + 1;
        item.retryCount = nextRetryCount;
        item.lastError = err?.message || 'Outbox processing error';
        if (nextRetryCount >= 5) {
          item.status = 'FAILED';
        } else {
          const delayMs = Math.min(60_000, 2 ** nextRetryCount * 1000);
          item.nextRetryAt = new Date(Date.now() + delayMs);
        }
        await repo.save(item);
      }
    }
  } finally {
    isDraining = false;
  }

  return processed;
}

export function startAchievementOutboxWorker(intervalMs = 3000): void {
  if (workerTimer) return;
  workerTimer = setInterval(() => {
    void drainAchievementOutbox().catch((err) => {
      console.error('[AchievementOutbox] worker error:', err?.message || err);
    });
  }, intervalMs);
  workerTimer.unref();
}

export function stopAchievementOutboxWorker(): void {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
}
