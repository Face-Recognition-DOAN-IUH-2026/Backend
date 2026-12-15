import { computePatronTrustScore } from '../../services/BorrowTrustService';

const baseLimits = {
  maxBorrowDays: 14,
  maxBorrowBooks: 3,
  maxBorrowBooksPerSlip: 3,
  maxRenewals: 1,
};

const baseTrustConfig = {
  enabled: true,
  goodThreshold: 70,
  warningThreshold: 40,
  warningMaxBooks: 2,
  restrictedMaxBooks: 1,
  earlyReminderDays: 3,
};

describe('computePatronTrustScore', () => {
  const nonPeakNow = new Date('2026-09-10T10:00:00Z');

  it('starts new patrons at 80 (good) with full borrow limit', () => {
    const res = computePatronTrustScore({
      records: [],
      limits: baseLimits,
      trustConfig: baseTrustConfig,
      now: nonPeakNow,
    });
    expect(res.trust_score).toBe(80);
    expect(res.trust_level).toBe('good');
    expect(res.recommended_max_books).toBe(3);
    expect(res.reminder_days_before).toBe(1);
    expect(res.requires_extra_confirmation).toBe(false);
  });

  it('increases score with on-time returns and good streak', () => {
    const res = computePatronTrustScore({
      records: Array.from({ length: 5 }, (_, i) => ({
        status: 'returned',
        borrowAt: new Date(`2026-08-0${i + 1}T08:00:00Z`),
        dueAt: new Date(`2026-08-1${i + 5}T08:00:00Z`),
        returnAt: new Date(`2026-08-1${i + 2}T08:00:00Z`),
        fineAmount: 0,
        damageFee: 0,
      })),
      limits: baseLimits,
      trustConfig: baseTrustConfig,
      now: nonPeakNow,
    });
    expect(res.trust_score).toBe(100);
    expect(res.trust_level).toBe('good');
    expect(res.stats.consecutive_on_time).toBe(5);
  });

  it('applies time-decay to old late returns and lowers score for recent late returns', () => {
    const oldLate = computePatronTrustScore({
      records: [
        {
          status: 'returned',
          borrowAt: new Date('2025-01-01T08:00:00Z'),
          dueAt: new Date('2025-01-10T08:00:00Z'),
          returnAt: new Date('2025-01-20T08:00:00Z'), // >1 year ago, >7 days late -> 25 * 0.2 = 5
          fineAmount: 50000,
        },
      ],
      limits: baseLimits,
      trustConfig: baseTrustConfig,
      now: nonPeakNow,
    });
    expect(oldLate.trust_score).toBe(75);
    expect(oldLate.trust_level).toBe('good');

    const recentHeavyLate = computePatronTrustScore({
      records: [
        {
          status: 'returned',
          borrowAt: new Date('2026-08-01T08:00:00Z'),
          dueAt: new Date('2026-08-10T08:00:00Z'),
          returnAt: new Date('2026-08-25T08:00:00Z'), // 15 days late -> -25
          fineAmount: 50000,
        },
        {
          status: 'borrowed',
          borrowAt: new Date('2026-08-26T08:00:00Z'),
          dueAt: new Date('2026-09-01T08:00:00Z'), // overdue right now -> -25
          returnAt: null,
        },
      ],
      limits: baseLimits,
      trustConfig: baseTrustConfig,
      now: nonPeakNow,
    });
    expect(recentHeavyLate.trust_score).toBe(30);
    expect(recentHeavyLate.trust_level).toBe('restricted');
    expect(recentHeavyLate.recommended_max_books).toBe(1);
    expect(recentHeavyLate.reminder_days_before).toBe(3);
    expect(recentHeavyLate.requires_extra_confirmation).toBe(true);
  });

  it('respects trustConfig.enabled = false (informational only)', () => {
    const res = computePatronTrustScore({
      records: [
        {
          status: 'borrowed',
          borrowAt: new Date('2026-08-01T08:00:00Z'),
          dueAt: new Date('2026-08-10T08:00:00Z'),
          returnAt: null,
        },
        {
          status: 'returned',
          borrowAt: new Date('2026-07-01T08:00:00Z'),
          dueAt: new Date('2026-07-10T08:00:00Z'),
          returnAt: new Date('2026-07-25T08:00:00Z'),
          fineAmount: 50000,
        },
      ],
      limits: baseLimits,
      trustConfig: { ...baseTrustConfig, enabled: false },
      now: nonPeakNow,
    });
    expect(res.trust_level).toBe('restricted');
    expect(res.recommended_max_books).toBe(3);
    expect(res.requires_extra_confirmation).toBe(false);
    expect(res.reminder_days_before).toBe(1);
  });
});
