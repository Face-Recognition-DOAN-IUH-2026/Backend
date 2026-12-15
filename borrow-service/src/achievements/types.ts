export type AchievementTier = 'bronze' | 'silver' | 'gold' | 'diamond';

export type AchievementStatus =
  | 'LOCKED'
  | 'IN_PROGRESS'
  | 'UNLOCKED'
  | 'ACTIVE'
  | 'AT_RISK'
  | 'PAUSED'
  | 'RECOVERED'
  | 'EXPIRED';

export type AchievementCode =
  | 'ON_TIME_MASTER'
  | 'KNOWLEDGE_BOOKWORM'
  | 'GENRE_EXPLORER'
  | 'EXAM_WARRIOR'
  | 'TRUST_GUARDIAN'
  | 'NIGHT_READER';

export interface BookReturnedEventPayload {
  eventId: string;
  userId: string;
  borrowRecordId: string;
  bookId: string;
  categories?: string | null;
  status: string;
  borrowAt: string;
  dueAt: string;
  returnAt: string;
  returnCondition?: string | null;
  fineAmount?: number;
  damageFee?: number;
}

export interface ReadingSessionEventPayload {
  eventId: string;
  userId: string;
  bookId?: string | null;
  sessionDate: string;
  startedAt: string;
  durationSec: number;
  source?: string;
}

export interface RecommendedAction {
  type: 'RETURN_OVERDUE' | 'RETURN_DUE_SOON' | 'PROTECT_TRUST' | 'CONTINUE_FEATURED_ACHIEVEMENT';
  priority: 'HIGH' | 'MEDIUM' | 'NORMAL';
  message: string;
  achievementCode?: string;
}

export const TIER_ORDER: AchievementTier[] = ['bronze', 'silver', 'gold', 'diamond'];
