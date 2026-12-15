import { validateBookReturnedEvent, validateNightReadingSession } from '../../achievements/EventValidator';
import { computeNudgeScore, computeRecommendedAction } from '../../achievements/NudgeEngine';
import { evaluateBookReturnForAchievement } from '../../achievements/RuleEngine';
import { AchievementDefinition } from '../../entities/AchievementDefinition';
import { UserAchievement } from '../../entities/UserAchievement';
import { PatronTrustAssessment } from '../../services/BorrowTrustService';

const makeTrust = (overrides: Partial<PatronTrustAssessment> = {}): PatronTrustAssessment => ({
  trust_score: 85,
  trust_level: 'good',
  trust_label: 'Uy tín Tốt',
  enabled: true,
  good_threshold: 70,
  warning_threshold: 40,
  recommended_max_books: 3,
  configured_max_books: 3,
  reminder_days_before: 1,
  requires_extra_confirmation: false,
  stats: {
    total_returned: 5,
    late_returned: 0,
    late_rate_pct: 0,
    consecutive_on_time: 5,
    active_borrows: 0,
    overdue_borrows: 0,
    due_soon_borrows: 0,
  },
  factors: [],
  ...overrides,
});

const makeDef = (
  code: string,
  tiers: Array<{ tier: 'bronze' | 'silver' | 'gold' | 'diamond'; target: number }>,
  seasonConfig: any = null,
): AchievementDefinition =>
  ({
    code,
    groupName: 'TEST',
    name: code,
    description: code,
    tiers,
    isSeasonal: Boolean(seasonConfig),
    seasonConfig,
    definitionVersion: 1,
    isActive: true,
  } as AchievementDefinition);

const makeUa = (code: string): UserAchievement =>
  ({
    id: 'ua-1',
    userId: 'user-1',
    achievementCode: code,
    currentTier: null,
    currentValue: 0,
    targetValue: 5,
    status: 'LOCKED',
    streakCount: 0,
    bestStreak: 0,
    graceUsedAt: null,
    lastQualifiedAt: null,
    unlockedAt: null,
    riskSince: null,
    recoveredAt: null,
    isShowcased: false,
    showcaseOrder: null,
    metadata: {},
    version: 1,
  } as UserAchievement);

describe('Achievement System v2.0 Engines', () => {
  it('ignores cancelled borrow records in EventValidator', () => {
    const res = validateBookReturnedEvent({
      eventId: 'e1',
      userId: 'u1',
      borrowRecordId: 'r1',
      bookId: 'b1',
      status: 'cancelled',
      borrowAt: '2026-12-01T08:00:00Z',
      dueAt: '2026-12-10T08:00:00Z',
      returnAt: '2026-12-05T08:00:00Z',
    });
    expect(res.valid).toBe(false);
  });

  it('prevents instant borrow-return farming (< 1 hour) from counting toward unique books', () => {
    const res = validateBookReturnedEvent({
      eventId: 'e2',
      userId: 'u1',
      borrowRecordId: 'r2',
      bookId: 'b1',
      status: 'returned',
      borrowAt: '2026-12-01T08:00:00Z',
      dueAt: '2026-12-10T08:00:00Z',
      returnAt: '2026-12-01T08:15:00Z',
    });
    expect(res.valid).toBe(true);
    expect(res.countsForUniqueBook).toBe(false);
  });

  it('counts unique_books only once per bookId for KNOWLEDGE_BOOKWORM even if borrowed multiple times', () => {
    const def = makeDef('KNOWLEDGE_BOOKWORM', [
      { tier: 'bronze', target: 5 },
      { tier: 'silver', target: 15 },
    ]);
    const ua = makeUa('KNOWLEDGE_BOOKWORM');
    const trust = makeTrust();

    const payload = {
      eventId: 'e3',
      userId: 'u1',
      borrowRecordId: 'r3',
      bookId: 'book-123',
      status: 'returned',
      borrowAt: '2026-12-01T08:00:00Z',
      dueAt: '2026-12-10T08:00:00Z',
      returnAt: '2026-12-05T08:00:00Z',
    };
    const validated = validateBookReturnedEvent(payload);
    const first = evaluateBookReturnForAchievement(def, ua, payload, validated, trust, new Set());
    expect(first.nextValue).toBe(1);

    ua.currentValue = first.nextValue;
    ua.metadata = first.metadata;
    const second = evaluateBookReturnForAchievement(def, ua, { ...payload, eventId: 'e4', borrowRecordId: 'r4' }, validated, trust, new Set());
    expect(second.nextValue).toBe(1); // still 1 unique book!
    expect(second.metadata.completed_loans).toBe(2);
  });

  it('supports Grace Period (PAUSED) and Recovery (RECOVERED) on ON_TIME_MASTER without losing best_streak', () => {
    const def = makeDef('ON_TIME_MASTER', [
      { tier: 'bronze', target: 5 },
      { tier: 'silver', target: 10 },
    ]);
    const ua = makeUa('ON_TIME_MASTER');
    ua.streakCount = 5;
    ua.bestStreak = 5;
    ua.currentValue = 5;
    ua.currentTier = 'bronze';
    ua.status = 'ACTIVE';

    const late1DayPayload = {
      eventId: 'e5',
      userId: 'u1',
      borrowRecordId: 'r5',
      bookId: 'b1',
      status: 'returned',
      borrowAt: '2026-12-01T08:00:00Z',
      dueAt: '2026-12-10T08:00:00Z',
      returnAt: '2026-12-10T20:00:00Z', // 12h late -> lateDays = 1 -> Grace Period
    };
    const vLate = validateBookReturnedEvent(late1DayPayload);
    const paused = evaluateBookReturnForAchievement(def, ua, late1DayPayload, vLate, makeTrust(), new Set(['bronze:GLOBAL']));
    expect(paused.nextStatus).toBe('PAUSED');
    expect(paused.nextStreakCount).toBe(5); // grace preserved streak
    expect(paused.nextBestStreak).toBe(5);

    ua.status = paused.nextStatus;
    ua.graceUsedAt = paused.graceUsedAt;
    const onTimePayload = {
      ...late1DayPayload,
      eventId: 'e6',
      borrowRecordId: 'r6',
      returnAt: '2026-12-09T08:00:00Z',
    };
    const recovered = evaluateBookReturnForAchievement(
      def,
      ua,
      onTimePayload,
      validateBookReturnedEvent(onTimePayload),
      makeTrust(),
      new Set(['bronze:GLOBAL']),
    );
    expect(recovered.nextStatus).toBe('RECOVERED');
    expect(recovered.nextStreakCount).toBe(6);
    expect(recovered.nextBestStreak).toBe(6);
    expect(recovered.recoveredAt).not.toBeNull();
  });

  it('applies Priority Override RETURN_OVERDUE when patron has overdue books regardless of NudgeScore', () => {
    const score = computeNudgeScore({
      progressRatio: 0.9,
      urgency: 0.9,
      feasibility: 0.9,
      intentFit: 0.9,
      riskFactor: 0.1,
    });
    expect(score).toBeGreaterThan(80);

    const action = computeRecommendedAction(
      makeTrust({
        trust_score: 55,
        trust_level: 'warning',
        stats: {
          total_returned: 5,
          late_returned: 0,
          late_rate_pct: 0,
          consecutive_on_time: 5,
          active_borrows: 1,
          overdue_borrows: 1,
          due_soon_borrows: 0,
        },
      }),
      { code: 'ON_TIME_MASTER', name: 'Bậc Thầy Đúng Hạn', currentValue: 9, targetValue: 10 },
    );
    expect(action.type).toBe('RETURN_OVERDUE');
    expect(action.priority).toBe('HIGH');
  });

  it('validates evening/night activity window (17:00-23:59 VN) and minimum 60s duration', () => {
    const validEvening = validateNightReadingSession({
      eventId: 'rs1',
      userId: 'u1',
      sessionDate: '2026-12-15',
      startedAt: '2026-12-15T12:00:00Z', // 19:00 VN
      durationSec: 120,
    });
    expect(validEvening.valid).toBe(true);

    const invalidMorning = validateNightReadingSession({
      eventId: 'rs2',
      userId: 'u1',
      sessionDate: '2026-12-15',
      startedAt: '2026-12-15T03:00:00Z', // 10:00 VN
      durationSec: 120,
    });
    expect(invalidMorning.valid).toBe(false);
  });

  it('returns PROTECT_TRUST action when overdue_borrows is 0 but trust_level is restricted', () => {
    const action = computeRecommendedAction(
      makeTrust({
        trust_score: 32,
        trust_level: 'restricted',
        trust_label: 'Cảnh báo cao',
        stats: {
          total_returned: 3,
          late_returned: 2,
          late_rate_pct: 67,
          consecutive_on_time: 0,
          active_borrows: 0,
          overdue_borrows: 0,
          due_soon_borrows: 0,
        },
      }),
      { code: 'TRUST_GUARDIAN', name: 'Hộ Vệ Uy Tín', currentValue: 0, targetValue: 5 },
    );
    expect(action.type).toBe('PROTECT_TRUST');
    expect(action.priority).toBe('MEDIUM');
  });
});
