import {
  buildForYouFeed,
  buildPatronProfile,
  scoreCandidates,
  type CatalogBook,
  type HistoryRecord,
  type StoredBehaviorEvent,
} from '../../services/recommendations/RecommendationEngine';

const NOW = new Date('2026-12-13T00:00:00Z').getTime();
const daysAgo = (d: number) => new Date(NOW - d * 24 * 60 * 60 * 1000).toISOString();

const catalog: CatalogBook[] = [
  { id: 'b1', isbn: '111', title: 'Clean Code', author: 'Robert Martin', category: 'IT', available_copies: 4, total_copies: 5, created_at: daysAgo(120) },
  { id: 'b2', isbn: '222', title: 'Clean Architecture', author: 'Robert Martin', category: 'IT', available_copies: 3, total_copies: 4, created_at: daysAgo(100) },
  { id: 'b3', isbn: '333', title: 'Refactoring', author: 'Martin Fowler', category: 'IT', available_copies: 2, total_copies: 3, created_at: daysAgo(90) },
  { id: 'b4', isbn: '444', title: 'Design Patterns', author: 'GoF', category: 'IT', available_copies: 3, total_copies: 3, created_at: daysAgo(10) },
  { id: 'b5', isbn: '555', title: 'Atomic Habits', author: 'James Clear', category: 'Skills', available_copies: 5, total_copies: 6, created_at: daysAgo(5) },
  { id: 'b6', isbn: '666', title: 'Deep Work', author: 'Cal Newport', category: 'Skills', available_copies: 4, total_copies: 4, created_at: daysAgo(15) },
  { id: 'b7', isbn: '777', title: 'Dune', author: 'Frank Herbert', category: 'Fiction', available_copies: 3, total_copies: 3, created_at: daysAgo(200) },
  { id: 'b8', isbn: '888', title: 'Sapiens', author: 'Yuval Harari', category: 'History', available_copies: 4, total_copies: 4, created_at: daysAgo(12) },
];

describe('RecommendationEngine (For-You Hybrid)', () => {
  it('handles cold-start patrons with trending and explore items', () => {
    const res = buildForYouFeed({
      catalog,
      history: [],
      events: [],
      trending: [
        { book_id: 'b5', borrow_count: 20, unique_patrons: 18, last_borrowed_at: daysAgo(1) },
        { book_id: 'b8', borrow_count: 10, unique_patrons: 9, last_borrowed_at: daysAgo(2) },
      ],
      limit: 6,
      nowMs: NOW,
    });

    expect(res.recommendations.length).toBe(6);
    expect(res.recommendations.some((r) => r.slot_type === 'trending')).toBe(true);
    expect(res.recommendations.some((r) => r.slot_type === 'explore')).toBe(true);
    expect(res.hasMore).toBe(true);
  });

  it('excludes borrowed and recently dismissed books', () => {
    const history: HistoryRecord[] = [
      { book_id: 'b1', isbn: '111', borrow_at: daysAgo(5), book: { id: 'b1', isbn: '111', author: 'Robert Martin', category: 'IT' } },
    ];
    const events: StoredBehaviorEvent[] = [
      { bookId: 'b2', eventType: 'dismiss', createdAt: daysAgo(2) },
    ];

    const res = buildForYouFeed({ catalog, history, events, limit: 10, nowMs: NOW });
    const ids = res.recommendations.map((r) => r.book_id);
    expect(ids).not.toContain('b1');
    expect(ids).not.toContain('b2');
  });

  it('weights recent interests higher than 90-day-old interests via time decay', () => {
    const history: HistoryRecord[] = [
      { book_id: 'b7', isbn: '777', borrow_at: daysAgo(90), book: { id: 'b7', author: 'Frank Herbert', category: 'Fiction' } },
    ];
    const events: StoredBehaviorEvent[] = [
      { bookId: 'b5', eventType: 'like', createdAt: daysAgo(1) },
      { bookId: 'b5', eventType: 'dwell', dwellMs: 12000, createdAt: daysAgo(1) },
    ];

    const profile = buildPatronProfile(catalog, history, events, NOW);
    expect((profile.categoryWeights.get('skills') || 0)).toBeGreaterThan(
      profile.categoryWeights.get('fiction') || 0,
    );
  });

  it('applies impression fatigue penalty after repeated unclicked impressions', () => {
    const profileNoFatigue = buildPatronProfile(catalog, [], [], NOW);
    const profileFatigued = buildPatronProfile(
      catalog,
      [],
      Array.from({ length: 6 }, () => ({ bookId: 'b5', eventType: 'impression' as const, createdAt: daysAgo(1) })),
      NOW,
    );

    const trending = [{ book_id: 'b5', borrow_count: 15, unique_patrons: 12, last_borrowed_at: daysAgo(1) }];
    const s1 = scoreCandidates(profileNoFatigue, catalog, trending, [], new Set(), NOW).find((s) => s.book.id === 'b5')!;
    const s2 = scoreCandidates(profileFatigued, catalog, trending, [], new Set(), NOW).find((s) => s.book.id === 'b5')!;

    expect(s2.totalScore).toBeLessThan(s1.totalScore);
  });

  it('supports pagination offset and excludeIds for infinite scroll', () => {
    const page1 = buildForYouFeed({ catalog, history: [], events: [], limit: 3, offset: 0, nowMs: NOW });
    const page2 = buildForYouFeed({
      catalog,
      history: [],
      events: [],
      limit: 3,
      offset: 0,
      excludeIds: page1.recommendations.map((r) => r.book_id),
      nowMs: NOW,
    });

    const ids1 = new Set(page1.recommendations.map((r) => r.book_id));
    expect(page2.recommendations.length).toBe(3);
    expect(page2.recommendations.every((r) => !ids1.has(r.book_id))).toBe(true);
  });

  it('avoids more than 2 consecutive items of the same category when alternatives exist', () => {
    const history: HistoryRecord[] = [
      { book_id: 'b1', isbn: '111', borrow_at: daysAgo(2), book: { id: 'b1', author: 'Robert Martin', category: 'IT' } },
    ];
    const res = buildForYouFeed({ catalog, history, events: [], limit: 6, nowMs: NOW });

    let maxRun = 1;
    let run = 1;
    for (let i = 1; i < res.recommendations.length; i++) {
      if (res.recommendations[i].category === res.recommendations[i - 1].category) {
        run += 1;
        maxRun = Math.max(maxRun, run);
      } else {
        run = 1;
      }
    }
    expect(maxRun).toBeLessThanOrEqual(2);
  });
});
