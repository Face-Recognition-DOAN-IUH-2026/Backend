import { AchievementDefinition, AchievementTierDef } from '../entities/AchievementDefinition';
import { UserAchievement } from '../entities/UserAchievement';
import { PatronTrustAssessment } from '../services/BorrowTrustService';
import { ValidatedBookReturn } from './EventValidator';
import { AchievementStatus, AchievementTier, BookReturnedEventPayload } from './types';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface RuleEvalResult {
  nextValue: number;
  nextTargetValue: number;
  nextTier: AchievementTier | null;
  newlyReachedTiers: AchievementTier[];
  nextStatus: AchievementStatus;
  nextStreakCount: number;
  nextBestStreak: number;
  graceUsedAt: Date | null;
  riskSince: Date | null;
  recoveredAt: Date | null;
  lastQualifiedAt: Date | null;
  seasonId: string;
  metadata: Record<string, any>;
  deltaValue: number;
}

export function resolveTierAndNextTarget(
  value: number,
  tiers: AchievementTierDef[],
): { currentTier: AchievementTier | null; nextTarget: number; reachedTiers: AchievementTier[] } {
  const sorted = [...tiers].sort((a, b) => a.target - b.target);
  let currentTier: AchievementTier | null = null;
  const reachedTiers: AchievementTier[] = [];
  let nextTarget = sorted[0]?.target ?? 1;

  for (const t of sorted) {
    if (value >= t.target) {
      currentTier = t.tier;
      reachedTiers.push(t.tier);
    } else {
      nextTarget = t.target;
      break;
    }
  }
  if (sorted.length > 0 && value >= sorted[sorted.length - 1].target) {
    nextTarget = sorted[sorted.length - 1].target;
  }

  return { currentTier, nextTarget, reachedTiers };
}

/** Đánh giá luật tiến độ cho từng huy chương dựa trên sự kiện trả sách. */
export function evaluateBookReturnForAchievement(
  def: AchievementDefinition,
  ua: UserAchievement,
  payload: BookReturnedEventPayload,
  validated: ValidatedBookReturn,
  trust: PatronTrustAssessment,
  alreadyUnlockedTiers: Set<string>,
  now: Date = new Date(),
): RuleEvalResult {
  const metadata = { ...(ua.metadata || {}) };
  let nextValue = ua.currentValue || 0;
  let nextStreak = ua.streakCount || 0;
  let nextBestStreak = ua.bestStreak || 0;
  let graceUsedAt = ua.graceUsedAt ? new Date(ua.graceUsedAt) : null;
  let riskSince = ua.riskSince ? new Date(ua.riskSince) : null;
  let recoveredAt = ua.recoveredAt ? new Date(ua.recoveredAt) : null;
  let lastQualifiedAt = ua.lastQualifiedAt ? new Date(ua.lastQualifiedAt) : null;
  let nextStatus: AchievementStatus = (ua.status as AchievementStatus) || 'LOCKED';
  let seasonId = 'GLOBAL';

  const prevValue = nextValue;

  switch (def.code) {
    case 'ON_TIME_MASTER': {
      if (validated.isOnTime) {
        const wasAtRiskOrPaused = nextStatus === 'AT_RISK' || nextStatus === 'PAUSED';
        nextStreak += 1;
        nextBestStreak = Math.max(nextBestStreak, nextStreak);
        nextValue = Math.max(nextValue, nextBestStreak);
        lastQualifiedAt = now;
        if (wasAtRiskOrPaused && trust.stats.overdue_borrows === 0) {
          recoveredAt = now;
          riskSince = null;
          nextStatus = 'RECOVERED';
        }
      } else {
        // Grace Period: cho phép 1 lần ân hạn nếu trễ <= 1 ngày và không hư hỏng, chưa dùng grace trong 30 ngày gần đây
        const canUseGrace =
          validated.lateDays <= 1 &&
          !validated.isDamaged &&
          nextStreak > 0 &&
          (!graceUsedAt || now.getTime() - graceUsedAt.getTime() >= 30 * DAY_MS);

        if (canUseGrace) {
          graceUsedAt = now;
          riskSince = riskSince ?? now;
          nextStatus = 'PAUSED';
        } else {
          nextStreak = 0;
          riskSince = riskSince ?? now;
          nextStatus = 'AT_RISK';
        }
      }
      break;
    }

    case 'KNOWLEDGE_BOOKWORM': {
      if (validated.countsForUniqueBook && payload.bookId) {
        const bookIds: string[] = Array.isArray(metadata.unique_book_ids) ? [...metadata.unique_book_ids] : [];
        if (!bookIds.includes(payload.bookId)) {
          bookIds.push(payload.bookId);
          metadata.unique_book_ids = bookIds;
          nextValue = bookIds.length;
          lastQualifiedAt = now;
        }
        metadata.completed_loans = Number(metadata.completed_loans || 0) + 1;
      }
      break;
    }

    case 'GENRE_EXPLORER': {
      if (validated.countsForUniqueBook && validated.genres.length > 0) {
        const genres: string[] = Array.isArray(metadata.unique_genres) ? [...metadata.unique_genres] : [];
        let added = false;
        for (const g of validated.genres) {
          const normalized = g.toLowerCase();
          if (!genres.includes(normalized)) {
            genres.push(normalized);
            added = true;
          }
        }
        if (added) {
          metadata.unique_genres = genres;
          nextValue = genres.length;
          lastQualifiedAt = now;
        }
      }
      break;
    }

    case 'EXAM_WARRIOR': {
      const sc = def.seasonConfig;
      if (sc?.startDate && sc?.endDate) {
        seasonId = sc.seasonId || 'SEASON';
        const retDate = new Date(payload.returnAt);
        const start = new Date(`${sc.startDate}T00:00:00.000Z`);
        const end = new Date(`${sc.endDate}T23:59:59.999Z`);
        if (retDate >= start && retDate <= end) {
          if (metadata.season_id !== seasonId) {
            metadata.season_id = seasonId;
            nextValue = 0;
          }
          if (validated.isOnTime) {
            nextValue += 1;
            lastQualifiedAt = now;
          }
        } else if (now > end) {
          nextStatus = 'EXPIRED';
        }
      }
      break;
    }

    case 'TRUST_GUARDIAN': {
      if (trust.trust_level === 'good' && validated.isOnTime) {
        const wasAtRisk = nextStatus === 'AT_RISK';
        nextValue += 1;
        lastQualifiedAt = now;
        if (wasAtRisk) {
          recoveredAt = now;
          riskSince = null;
          nextStatus = 'RECOVERED';
        }
      } else if (trust.trust_level !== 'good') {
        riskSince = riskSince ?? now;
        nextStatus = 'AT_RISK';
      }
      break;
    }

    case 'NIGHT_READER': {
      if (validated.isOnTime) {
        const retDate = new Date(payload.returnAt);
        const vnDate = new Date(retDate.getTime() + 7 * 60 * 60 * 1000);
        const vnHour = vnDate.getUTCHours();
        if (vnHour >= 17 && vnHour <= 23) {
          const dayKey = vnDate.toISOString().slice(0, 10);
          const dates: string[] = Array.isArray(metadata.evening_dates) ? [...metadata.evening_dates] : [];
          if (!dates.includes(dayKey)) {
            dates.push(dayKey);
            metadata.evening_dates = dates;
            nextValue += 1;
            lastQualifiedAt = now;
          }
        }
      }
      break;
    }

    default:
      break;
  }

  const { currentTier, nextTarget, reachedTiers } = resolveTierAndNextTarget(nextValue, def.tiers || []);
  const newlyReachedTiers = reachedTiers.filter((t) => !alreadyUnlockedTiers.has(`${t}:${seasonId}`));

  if (nextStatus !== 'AT_RISK' && nextStatus !== 'PAUSED' && nextStatus !== 'RECOVERED' && nextStatus !== 'EXPIRED') {
    if (currentTier) {
      nextStatus = def.code === 'ON_TIME_MASTER' || def.code === 'TRUST_GUARDIAN' ? 'ACTIVE' : 'UNLOCKED';
    } else if (nextValue > 0) {
      nextStatus = 'IN_PROGRESS';
    } else {
      nextStatus = 'LOCKED';
    }
  }

  return {
    nextValue,
    nextTargetValue: nextTarget,
    nextTier: currentTier,
    newlyReachedTiers,
    nextStatus,
    nextStreakCount: nextStreak,
    nextBestStreak,
    graceUsedAt,
    riskSince,
    recoveredAt,
    lastQualifiedAt,
    seasonId,
    metadata,
    deltaValue: nextValue - prevValue,
  };
}
