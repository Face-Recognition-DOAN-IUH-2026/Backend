import { BookReturnedEventPayload, ReadingSessionEventPayload } from './types';

const ONE_HOUR_MS = 60 * 60 * 1000;

export interface ValidatedBookReturn {
  valid: boolean;
  reason?: string;
  isOnTime: boolean;
  lateDays: number;
  isDamaged: boolean;
  countsForUniqueBook: boolean;
  genres: string[];
}

/** Kiểm tra tính hợp lệ và chống gian lận cho sự kiện trả sách. */
export function validateBookReturnedEvent(payload: BookReturnedEventPayload): ValidatedBookReturn {
  const status = String(payload.status || '').toLowerCase();
  if (status === 'cancelled' || status !== 'returned') {
    return {
      valid: false,
      reason: `Ignored non-returned status: ${payload.status}`,
      isOnTime: false,
      lateDays: 0,
      isDamaged: false,
      countsForUniqueBook: false,
      genres: [],
    };
  }

  const borrowAt = new Date(payload.borrowAt);
  const dueAt = new Date(payload.dueAt);
  const returnAt = new Date(payload.returnAt);

  if (Number.isNaN(borrowAt.getTime()) || Number.isNaN(dueAt.getTime()) || Number.isNaN(returnAt.getTime())) {
    return {
      valid: false,
      reason: 'Invalid timestamps on borrow record',
      isOnTime: false,
      lateDays: 0,
      isDamaged: false,
      countsForUniqueBook: false,
      genres: [],
    };
  }

  const fine = Number(payload.fineAmount || 0);
  const damage = Number(payload.damageFee || 0);
  const isDamaged =
    damage > 0 || ['minor_damage', 'major_damage', 'lost'].includes(String(payload.returnCondition || '').toLowerCase());
  const lateMs = returnAt.getTime() - dueAt.getTime();
  const lateDays = lateMs > 0 ? Math.ceil(lateMs / (24 * 60 * 60 * 1000)) : 0;
  const isOnTime = lateMs <= 0 && fine <= 0 && !isDamaged;

  // Chống gian lận mượn-trả ngay lập tức (< 1 giờ)
  const holdDurationMs = returnAt.getTime() - borrowAt.getTime();
  const countsForUniqueBook = holdDurationMs >= ONE_HOUR_MS && !isDamaged;

  const genres = String(payload.categories || '')
    .split(/[,;|]+/)
    .map((g) => g.trim())
    .filter(Boolean);

  return {
    valid: true,
    isOnTime,
    lateDays,
    isDamaged,
    countsForUniqueBook,
    genres,
  };
}

/** Kiểm tra phiên đọc/tương tác buổi chiều tối hợp lệ: khung giờ 17:00–23:59 (GMT+7) và thời lượng >= 60s. */
export function validateNightReadingSession(payload: ReadingSessionEventPayload): { valid: boolean; reason?: string } {
  if (!payload.durationSec || payload.durationSec < 60) {
    return { valid: false, reason: 'Session duration under 60 seconds' };
  }
  const started = new Date(payload.startedAt);
  if (Number.isNaN(started.getTime())) {
    return { valid: false, reason: 'Invalid startedAt timestamp' };
  }
  // Convert to Asia/Ho_Chi_Minh (UTC+7)
  const vnHour = (started.getUTCHours() + 7) % 24;
  const isEveningHour = vnHour >= 17 && vnHour <= 23;
  if (!isEveningHour) {
    return { valid: false, reason: `Hour ${vnHour} is outside evening reading window (17:00-23:59)` };
  }
  return { valid: true };
}
