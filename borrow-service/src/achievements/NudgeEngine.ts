import { PatronTrustAssessment } from '../services/BorrowTrustService';
import { RecommendedAction } from './types';

export interface NudgeInputs {
  progressRatio: number; // P in [0, 1]
  urgency: number; // U in [0, 1]
  feasibility: number; // F in [0, 1]
  intentFit: number; // I in [0, 1]
  riskFactor: number; // R in [0, 1]
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/**
 * Tính NudgeScore chuẩn hóa 0–100:
 * NudgeScore = 100 * (0.35P + 0.30U + 0.20F + 0.15I) * (1 - 0.6R)
 */
export function computeNudgeScore(input: NudgeInputs): number {
  const P = clamp01(input.progressRatio);
  const U = clamp01(input.urgency);
  const F = clamp01(input.feasibility);
  const I = clamp01(input.intentFit);
  const R = clamp01(input.riskFactor);

  const raw = 100 * (0.35 * P + 0.3 * U + 0.2 * F + 0.15 * I) * (1 - 0.6 * R);
  return Math.round(Math.max(0, Math.min(100, raw)));
}

/**
 * Priority Override: Nếu độc giả đang có sách quá hạn hoặc sắp đến hạn,
 * luôn ưu tiên hành động bảo vệ uy tín thay vì gợi ý mượn thêm sách.
 */
export function computeRecommendedAction(
  trust: PatronTrustAssessment,
  featured?: { code: string; name: string; currentValue: number; targetValue: number } | null,
): RecommendedAction {
  if (trust.stats.overdue_borrows > 0) {
    return {
      type: 'RETURN_OVERDUE',
      priority: 'HIGH',
      message: `Bạn đang có ${trust.stats.overdue_borrows} cuốn sách quá hạn. Hãy hoàn tất trả sách để bảo vệ uy tín.`,
    };
  }

  if (trust.stats.due_soon_borrows > 0) {
    return {
      type: 'RETURN_DUE_SOON',
      priority: 'MEDIUM',
      message: `Bạn có ${trust.stats.due_soon_borrows} cuốn sắp đến hạn trả trong 48 giờ tới. Trả đúng hạn để giữ chuỗi thành tích.`,
    };
  }

  if (trust.trust_level !== 'good') {
    return {
      type: 'PROTECT_TRUST',
      priority: 'MEDIUM',
      message: `Điểm uy tín hiện ở mức ${trust.trust_label} (${trust.trust_score}đ). Hãy mượn và trả sách đúng hạn để khôi phục uy tín về vùng Tốt.`,
    };
  }

  if (featured) {
    const remaining = Math.max(1, featured.targetValue - featured.currentValue);
    return {
      type: 'CONTINUE_FEATURED_ACHIEVEMENT',
      priority: 'NORMAL',
      achievementCode: featured.code,
      message: `Chỉ còn ${remaining} bước nữa để đạt mốc tiếp theo của "${featured.name}".`,
    };
  }

  return {
    type: 'CONTINUE_FEATURED_ACHIEVEMENT',
    priority: 'NORMAL',
    message: 'Hãy mượn và hoàn tất sách đúng hạn để mở khóa huy chương đầu tiên của bạn!',
  };
}
