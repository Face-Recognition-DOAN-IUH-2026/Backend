import { AppDataSource } from '../data-source';
import { BorrowRecord } from '../entities/BorrowRecord';
import { configService, BorrowLimits, TrustConfig } from './ConfigService';

export type TrustLevel = 'good' | 'warning' | 'restricted';

export interface TrustFactor {
  code: string;
  label: string;
  delta: number;
  detail: string;
}

export interface PatronTrustAssessment {
  trust_score: number;
  trust_level: TrustLevel;
  trust_label: string;
  enabled: boolean;
  good_threshold: number;
  warning_threshold: number;
  recommended_max_books: number;
  configured_max_books: number;
  reminder_days_before: number;
  requires_extra_confirmation: boolean;
  stats: {
    total_returned: number;
    late_returned: number;
    late_rate_pct: number;
    consecutive_on_time: number;
    active_borrows: number;
    overdue_borrows: number;
    due_soon_borrows: number;
  };
  factors: TrustFactor[];
}

export interface RequestedBookContext {
  bookId: string;
  availableCopies?: number;
  totalCopies?: number;
  categories?: string | null;
}

export interface TrustComputeInput {
  records: Array<{
    status: string;
    borrowAt: Date;
    dueAt: Date;
    returnAt: Date | null;
    returnCondition?: string | null;
    fineAmount?: number | string | null;
    damageFee?: number | string | null;
  }>;
  limits: BorrowLimits;
  trustConfig: TrustConfig;
  requestedBooks?: RequestedBookContext[];
  borrowDays?: number;
  now?: Date;
}

const PEAK_MONTHS = new Set([5, 6, 11, 12]);
const DAY_MS = 24 * 60 * 60 * 1000;

function decayMultiplier(eventDate: Date, now: Date): number {
  const ageDays = Math.max(0, (now.getTime() - eventDate.getTime()) / DAY_MS);
  if (ageDays <= 180) return 1.0;
  if (ageDays <= 365) return 0.5;
  return 0.2;
}

interface EvaluatedReturnedRecord {
  retDate: Date;
  lateDays: number;
  isDamaged: boolean;
  isLate: boolean;
}

function evaluateReturnedRecord(
  r: TrustComputeInput['records'][number],
  now: Date,
): EvaluatedReturnedRecord {
  const retDate = r.returnAt ? new Date(r.returnAt) : now;
  const dueDate = new Date(r.dueAt);
  const fine = Number(r.fineAmount || 0);
  const damage = Number(r.damageFee || 0);
  const lateDays = Math.max(0, Math.ceil((retDate.getTime() - dueDate.getTime()) / DAY_MS));
  const isDamaged =
    damage > 0 || ['minor_damage', 'major_damage', 'lost'].includes(String(r.returnCondition || '').toLowerCase());
  const isLate = retDate.getTime() > dueDate.getTime() || fine > 0;
  return { retDate, lateDays, isDamaged, isLate };
}

/** Tính Điểm Uy Tín Độc Giả (0–100, khởi điểm 80) từ dữ liệu mượn/trả thực tế. */
export function computePatronTrustScore(input: TrustComputeInput): PatronTrustAssessment {
  const now = input.now ?? new Date();
  const { limits, trustConfig } = input;
  const factors: TrustFactor[] = [];

  let score = 80;

  const returned = input.records
    .filter((r) => r.status === 'returned' || r.returnAt !== null)
    .sort((a, b) => new Date(b.returnAt || b.dueAt).getTime() - new Date(a.returnAt || a.dueAt).getTime());

  const active = input.records.filter((r) => r.status === 'borrowed' && !r.returnAt);

  let lateReturned = 0;
  let onTimeBonusTotal = 0;
  let latePenaltyTotal = 0;

  for (const r of returned) {
    const { retDate, lateDays, isDamaged, isLate } = evaluateReturnedRecord(r, now);

    if (isLate || isDamaged) {
      lateReturned += 1;
      const mult = decayMultiplier(retDate, now);
      const basePenalty = isDamaged || lateDays > 7 ? 25 : lateDays >= 4 ? 15 : 8;
      latePenaltyTotal += Math.round(basePenalty * mult);
    } else {
      onTimeBonusTotal += 3;
    }
  }

  // Tính chuỗi trả đúng hạn liên tiếp gần nhất (không tính phạt/hư hỏng)
  let consecutiveOnTime = 0;
  for (const r of returned) {
    const { isDamaged, isLate } = evaluateReturnedRecord(r, now);
    if (isLate || isDamaged) break;
    consecutiveOnTime += 1;
  }

  if (onTimeBonusTotal > 0) {
    const capped = Math.min(20, onTimeBonusTotal);
    score += capped;
    factors.push({
      code: 'on_time_returns',
      label: 'Lịch sử trả đúng hạn',
      delta: capped,
      detail: `${returned.length - lateReturned}/${returned.length} lượt trả đúng hạn (+${capped}đ)`,
    });
  }

  if (consecutiveOnTime >= 5) {
    score += 10;
    factors.push({
      code: 'good_streak_5',
      label: 'Chuỗi trả đúng hạn liên tiếp',
      delta: 10,
      detail: `${consecutiveOnTime} lượt gần nhất đều đúng hạn (+10đ)`,
    });
  } else if (consecutiveOnTime >= 3) {
    score += 5;
    factors.push({
      code: 'good_streak_3',
      label: 'Chuỗi trả đúng hạn liên tiếp',
      delta: 5,
      detail: `${consecutiveOnTime} lượt gần nhất đúng hạn (+5đ)`,
    });
  }

  if (latePenaltyTotal > 0) {
    const cappedPenalty = Math.min(60, latePenaltyTotal);
    score -= cappedPenalty;
    const rate = returned.length > 0 ? Math.round((lateReturned / returned.length) * 100) : 0;
    factors.push({
      code: 'late_or_damage_history',
      label: 'Tỷ lệ trả trễ / hư hỏng quá khứ',
      delta: -cappedPenalty,
      detail: `${lateReturned}/${returned.length} lượt (${rate}%, có giảm nhẹ theo thời gian)`,
    });
  }

  // Trạng thái hiện tại
  const overdueBorrows = active.filter((r) => new Date(r.dueAt).getTime() < now.getTime()).length;
  const dueSoonBorrows = active.filter((r) => {
    const diff = new Date(r.dueAt).getTime() - now.getTime();
    return diff >= 0 && diff <= 2 * DAY_MS;
  }).length;

  if (overdueBorrows > 0) {
    const overduePenalty = Math.min(45, 25 + (overdueBorrows - 1) * 10);
    score -= overduePenalty;
    factors.push({
      code: 'current_overdue',
      label: 'Đang giữ sách quá hạn',
      delta: -overduePenalty,
      detail: `Có ${overdueBorrows} cuốn đang quá hạn (tạm trừ -${overduePenalty}đ đến khi trả xong)`,
    });
  } else if (dueSoonBorrows > 0) {
    factors.push({
      code: 'current_due_soon',
      label: 'Có sách sắp đến hạn',
      delta: 0,
      detail: `${dueSoonBorrows} cuốn sắp đến hạn trong 48 giờ tới (tự động nhắc sớm, không trừ điểm)`,
    });
  }

  // Ngữ cảnh lượt mượn (không trừ điểm uy tín, chỉ kích hoạt nhắc hạn sớm khi có giao dịch mượn)
  const requestedCount = input.requestedBooks?.length ?? 0;
  const hasBorrowContext = active.length > 0 || requestedCount > 0;

  const hasScarceOrHotBook = (input.requestedBooks || []).some((b) => {
    const avail = b.availableCopies ?? 99;
    const total = b.totalCopies ?? 99;
    const cat = String(b.categories || '').toLowerCase();
    const isTextbook = cat.includes('giáo trình') || cat.includes('textbook');
    return avail <= 2 || (total > 0 && avail / total <= 0.25) || isTextbook;
  });
  if (hasScarceOrHotBook) {
    factors.push({
      code: 'scarce_or_textbook',
      label: 'Tài liệu khan hiếm / giáo trình',
      delta: 0,
      detail: 'Sách giáo trình hoặc còn ít bản trống — ưu tiên nhắc hạn sớm, không trừ điểm',
    });
  }

  const month = now.getMonth() + 1;
  const isPeakWithBorrow = PEAK_MONTHS.has(month) && hasBorrowContext;
  const isShortTerm = input.borrowDays !== undefined && input.borrowDays <= 7 && hasBorrowContext;
  if (isPeakWithBorrow || isShortTerm) {
    factors.push({
      code: 'peak_or_short_term',
      label: isPeakWithBorrow ? 'Mùa cao điểm thư viện' : 'Kỳ hạn mượn ngắn',
      delta: 0,
      detail: isPeakWithBorrow
        ? `Tháng ${month} cao điểm ôn thi — tự động nhắc hạn sớm giúp tránh quên, không trừ điểm`
        : `Thời hạn mượn ngắn (${input.borrowDays} ngày) — tự động nhắc hạn sớm, không trừ điểm`,
    });
  }

  // Không cho phép giữ trạng thái Uy tín Tốt (Xanh) khi đang giữ sách quá hạn
  if (trustConfig.enabled && overdueBorrows > 0) {
    score = Math.min(score, Math.max(0, trustConfig.goodThreshold - 1));
  }

  const clampedScore = Math.max(0, Math.min(100, Math.round(score)));
  const trustLevel: TrustLevel =
    clampedScore >= trustConfig.goodThreshold
      ? 'good'
      : clampedScore >= trustConfig.warningThreshold
        ? 'warning'
        : 'restricted';

  const trustLabel =
    trustLevel === 'good'
      ? clampedScore >= 90
        ? 'Uy tín Xuất sắc'
        : 'Uy tín Tốt'
      : trustLevel === 'warning'
        ? 'Cần lưu ý'
        : 'Cảnh báo cao';

  const configuredMax = limits.maxBorrowBooks;
  let recommendedMax = configuredMax;
  if (trustConfig.enabled) {
    if (trustLevel === 'warning') {
      recommendedMax = Math.min(configuredMax, Math.max(1, trustConfig.warningMaxBooks));
    } else if (trustLevel === 'restricted') {
      recommendedMax = Math.min(configuredMax, Math.max(1, trustConfig.restrictedMaxBooks));
    }
  }

  const needsContextEarlyReminder = dueSoonBorrows > 0 || hasScarceOrHotBook || isPeakWithBorrow || isShortTerm;
  const reminderDaysBefore =
    trustConfig.enabled && (trustLevel !== 'good' || needsContextEarlyReminder)
      ? trustConfig.earlyReminderDays
      : 1;

  return {
    trust_score: clampedScore,
    trust_level: trustLevel,
    trust_label: trustLabel,
    enabled: trustConfig.enabled,
    good_threshold: trustConfig.goodThreshold,
    warning_threshold: trustConfig.warningThreshold,
    recommended_max_books: recommendedMax,
    configured_max_books: configuredMax,
    reminder_days_before: reminderDaysBefore,
    requires_extra_confirmation: trustConfig.enabled && trustLevel === 'restricted',
    stats: {
      total_returned: returned.length,
      late_returned: lateReturned,
      late_rate_pct: returned.length > 0 ? Math.round((lateReturned / returned.length) * 100) : 0,
      consecutive_on_time: consecutiveOnTime,
      active_borrows: active.length,
      overdue_borrows: overdueBorrows,
      due_soon_borrows: dueSoonBorrows,
    },
    factors,
  };
}

export class BorrowTrustService {
  /** Đánh giá Điểm Uy Tín Độc Giả trực tiếp từ cơ sở dữ liệu borrow_records và cấu hình hiện hành. */
  async assessPatron(
    patronId: string,
    options?: { requestedBooks?: RequestedBookContext[]; borrowDays?: number },
  ): Promise<PatronTrustAssessment> {
    const repo = AppDataSource.getRepository(BorrowRecord);
    const [records, limits, trustConfig] = await Promise.all([
      repo.find({
        where: { patronId },
        select: ['status', 'borrowAt', 'dueAt', 'returnAt', 'returnCondition', 'fineAmount', 'damageFee'],
        order: { borrowAt: 'DESC' },
      }),
      configService.getBorrowLimits(),
      configService.getTrustConfig(),
    ]);

    return computePatronTrustScore({
      records,
      limits,
      trustConfig,
      requestedBooks: options?.requestedBooks,
      borrowDays: options?.borrowDays ?? limits.maxBorrowDays,
    });
  }

  /** Đánh giá hàng loạt mức uy tín và số ngày nhắc sớm cho danh sách patronId. */
  async assessBulk(patronIds: string[]): Promise<Record<string, PatronTrustAssessment>> {
    const uniqueIds = [...new Set(patronIds.filter(Boolean))];
    if (uniqueIds.length === 0) return {};

    const repo = AppDataSource.getRepository(BorrowRecord);
    const [allRecords, limits, trustConfig] = await Promise.all([
      repo
        .createQueryBuilder('r')
        .select([
          'r.patronId',
          'r.status',
          'r.borrowAt',
          'r.dueAt',
          'r.returnAt',
          'r.returnCondition',
          'r.fineAmount',
          'r.damageFee',
        ])
        .where('r.patronId IN (:...ids)', { ids: uniqueIds })
        .getMany(),
      configService.getBorrowLimits(),
      configService.getTrustConfig(),
    ]);

    const byPatron = new Map<string, BorrowRecord[]>();
    for (const r of allRecords) {
      const list = byPatron.get(r.patronId) || [];
      list.push(r);
      byPatron.set(r.patronId, list);
    }

    const result: Record<string, PatronTrustAssessment> = {};
    for (const pid of uniqueIds) {
      result[pid] = computePatronTrustScore({
        records: byPatron.get(pid) || [],
        limits,
        trustConfig,
        borrowDays: limits.maxBorrowDays,
      });
    }
    return result;
  }
}

export const borrowTrustService = new BorrowTrustService();
