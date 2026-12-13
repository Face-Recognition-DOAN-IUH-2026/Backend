import type { RecommendationEventType } from '../../entities/PatronBookEvent';

export const HALF_LIFE_DAYS = 30;
export const DECAY_LAMBDA = Math.LN2 / HALF_LIFE_DAYS;
export const DISMISS_BLOCK_DAYS = 60;
export const IMPRESSION_FATIGUE_THRESHOLD = 3;
export const DWELL_BONUS_THRESHOLD_MS = 8000;

export const EVENT_WEIGHTS: Record<RecommendationEventType, number> = {
  borrow: 10,
  waitlist: 7,
  like: 6,
  dwell: 3,
  view: 2,
  click: 2,
  impression: 0,
  dismiss: -15,
};

/** Fixed For-You mix ratios (Exploit vs Social/Trending vs Explore). */
export const SLOT_RATIOS = {
  personalized: 0.65,
  socialOrTrending: 0.2,
  explore: 0.15,
} as const;

export const MAX_CONSECUTIVE_SAME_AUTHOR = 2;
export const MAX_CONSECUTIVE_SAME_CATEGORY = 2;

export function timeDecay(ageDays: number, halfLifeDays = HALF_LIFE_DAYS): number {
  if (!Number.isFinite(ageDays) || ageDays <= 0) return 1;
  const lambda = Math.LN2 / halfLifeDays;
  return Math.exp(-lambda * ageDays);
}

export function ageInDays(dateInput: Date | string | null | undefined, nowMs = Date.now()): number {
  if (!dateInput) return 0;
  const ts = dateInput instanceof Date ? dateInput.getTime() : Date.parse(dateInput);
  if (!Number.isFinite(ts)) return 0;
  return Math.max(0, (nowMs - ts) / (1000 * 60 * 60 * 24));
}
