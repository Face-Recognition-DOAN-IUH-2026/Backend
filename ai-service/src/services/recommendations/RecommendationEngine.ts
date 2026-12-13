import type {
  RecommendationEventType,
  RecommendationSlotType,
} from '../../entities/PatronBookEvent';
import type { BookRecommendation } from '../types';
import {
  DISMISS_BLOCK_DAYS,
  DWELL_BONUS_THRESHOLD_MS,
  EVENT_WEIGHTS,
  IMPRESSION_FATIGUE_THRESHOLD,
  MAX_CONSECUTIVE_SAME_AUTHOR,
  MAX_CONSECUTIVE_SAME_CATEGORY,
  SLOT_RATIOS,
  ageInDays,
  timeDecay,
} from './weights';

export interface CatalogBook {
  id?: string;
  isbn?: string;
  title?: string;
  author?: string | null;
  cover_url?: string | null;
  category?: string | null;
  categories?: string | null;
  language?: string | null;
  average_rating?: number | string | null;
  available_copies?: number | null;
  total_copies?: number | null;
  created_at?: string | Date | null;
}

export interface HistoryRecord {
  book_id?: string;
  isbn?: string;
  borrow_at?: string | Date | null;
  created_at?: string | Date | null;
  book?: {
    id?: string;
    isbn?: string;
    author?: string | null;
    category?: string | null;
    categories?: string | null;
    language?: string | null;
  } | null;
}

export interface StoredBehaviorEvent {
  bookId: string;
  isbn?: string | null;
  eventType: RecommendationEventType;
  dwellMs?: number | null;
  createdAt: Date | string;
}

export interface TrendingBookStat {
  book_id: string;
  borrow_count: number;
  unique_patrons: number;
  last_borrowed_at?: string | Date | null;
}

export interface CoBorrowStat {
  book_id: string;
  co_borrow_count: number;
}

export interface PatronProfile {
  borrowedBookIds: Set<string>;
  borrowedIsbns: Set<string>;
  dismissedBookIds: Set<string>;
  likedBookIds: Set<string>;
  impressionCounts: Map<string, number>;
  categoryWeights: Map<string, number>;
  authorWeights: Map<string, number>;
  languageWeights: Map<string, number>;
  totalSignalWeight: number;
}

export interface ScoredBook {
  book: CatalogBook;
  slotType: RecommendationSlotType;
  totalScore: number;
  personalScore: number;
  collabScore: number;
  trendingScore: number;
  availabilityScore: number;
  freshnessScore: number;
  reason: string;
  tags: string[];
}

export interface FeedOptions {
  catalog: CatalogBook[];
  history: HistoryRecord[];
  events: StoredBehaviorEvent[];
  trending?: TrendingBookStat[];
  coBorrowed?: CoBorrowStat[];
  limit?: number;
  offset?: number;
  excludeIds?: string[];
  nowMs?: number;
}

function norm(value: string | null | undefined): string {
  return (value || '').trim().toLowerCase();
}

function normIsbn(value: string | null | undefined): string {
  return (value || '').replace(/-/g, '').trim();
}

function primaryCategory(book: { category?: string | null; categories?: string | null } | null | undefined): string {
  const raw = book?.category || book?.categories || '';
  return raw.split(/[,;/|]/)[0]?.trim() || '';
}

function addWeight(map: Map<string, number>, key: string, delta: number): void {
  if (!key || !Number.isFinite(delta)) return;
  map.set(key, (map.get(key) || 0) + delta);
}

/** Build a time-decayed interest profile from borrows + behavioral events. */
export function buildPatronProfile(
  catalog: CatalogBook[],
  history: HistoryRecord[],
  events: StoredBehaviorEvent[],
  nowMs = Date.now(),
): PatronProfile {
  const profile: PatronProfile = {
    borrowedBookIds: new Set(),
    borrowedIsbns: new Set(),
    dismissedBookIds: new Set(),
    likedBookIds: new Set(),
    impressionCounts: new Map(),
    categoryWeights: new Map(),
    authorWeights: new Map(),
    languageWeights: new Map(),
    totalSignalWeight: 0,
  };

  const bookById = new Map<string, CatalogBook>();
  const bookByIsbn = new Map<string, CatalogBook>();
  for (const b of catalog) {
    if (b.id) bookById.set(b.id, b);
    const isbn = normIsbn(b.isbn);
    if (isbn) bookByIsbn.set(isbn, b);
  }

  for (const rec of history) {
    const bookId = rec.book_id || rec.book?.id || '';
    const isbn = normIsbn(rec.isbn || rec.book?.isbn);
    if (bookId) profile.borrowedBookIds.add(bookId);
    if (isbn) profile.borrowedIsbns.add(isbn);

    const decay = timeDecay(ageInDays(rec.borrow_at || rec.created_at, nowMs));
    const w = EVENT_WEIGHTS.borrow * decay;
    const cat = norm(primaryCategory(rec.book) || primaryCategory(bookById.get(bookId) || bookByIsbn.get(isbn)));
    const author = norm(rec.book?.author || bookById.get(bookId)?.author || bookByIsbn.get(isbn)?.author);
    const lang = norm(rec.book?.language || bookById.get(bookId)?.language || bookByIsbn.get(isbn)?.language);
    if (cat) addWeight(profile.categoryWeights, cat, w);
    if (author) addWeight(profile.authorWeights, author, w);
    if (lang) addWeight(profile.languageWeights, lang, w * 0.3);
    profile.totalSignalWeight += Math.max(0, w);
  }

  for (const ev of events) {
    const days = ageInDays(ev.createdAt, nowMs);
    if (ev.eventType === 'impression') {
      profile.impressionCounts.set(ev.bookId, (profile.impressionCounts.get(ev.bookId) || 0) + 1);
      continue;
    }
    if (ev.eventType === 'dismiss') {
      if (days <= DISMISS_BLOCK_DAYS) {
        profile.dismissedBookIds.add(ev.bookId);
      }
      const book = bookById.get(ev.bookId) || bookByIsbn.get(normIsbn(ev.isbn));
      const decay = timeDecay(days);
      const cat = norm(primaryCategory(book));
      const author = norm(book?.author);
      if (cat) addWeight(profile.categoryWeights, cat, -2 * decay);
      if (author) addWeight(profile.authorWeights, author, -3 * decay);
      continue;
    }
    if (ev.eventType === 'like') {
      profile.likedBookIds.add(ev.bookId);
    }

    let baseWeight = EVENT_WEIGHTS[ev.eventType] ?? 0;
    if (ev.eventType === 'dwell' && (ev.dwellMs ?? 0) < DWELL_BONUS_THRESHOLD_MS) {
      baseWeight = 0.5;
    }
    const decay = timeDecay(days);
    const w = baseWeight * decay;
    const book = bookById.get(ev.bookId) || bookByIsbn.get(normIsbn(ev.isbn));
    const cat = norm(primaryCategory(book));
    const author = norm(book?.author);
    const lang = norm(book?.language);
    if (cat) addWeight(profile.categoryWeights, cat, w);
    if (author) addWeight(profile.authorWeights, author, w);
    if (lang) addWeight(profile.languageWeights, lang, w * 0.25);
    if (w > 0) profile.totalSignalWeight += w;
  }

  return profile;
}

function classifyAndReason(
  book: CatalogBook,
  personalScore: number,
  collabScore: number,
  trendingScore: number,
  freshnessScore: number,
  isColdStart: boolean,
  hasLikedSignal: boolean,
): { slotType: RecommendationSlotType; reason: string; tags: string[] } {
  const tags: string[] = [];
  if (trendingScore >= 10) tags.push('Xu hướng');
  if (collabScore >= 10) tags.push('Cùng đọc');
  if (freshnessScore >= 4) tags.push('Mới nhập');

  if (!isColdStart && personalScore >= 18) {
    tags.unshift('Dành cho bạn');
    const reason = hasLikedSignal
      ? 'Phù hợp với sách bạn đã quan tâm gần đây'
      : book.author
        ? `Cùng gu tác giả/thể loại với sách bạn hay đọc`
        : 'Khớp với sở thích đọc gần đây của bạn';
    return { slotType: 'personalized', reason, tags: Array.from(new Set(tags)).slice(0, 3) };
  }
  if (collabScore >= 8) {
    return {
      slotType: 'cohort',
      reason: 'Nhiều độc giả có cùng gu cũng mượn cuốn này',
      tags: Array.from(new Set(['Cùng đọc', ...tags])).slice(0, 3),
    };
  }
  if (trendingScore >= 8) {
    return {
      slotType: 'trending',
      reason: 'Đang được mượn nhiều trong 30 ngày qua',
      tags: Array.from(new Set(['Xu hướng', ...tags])).slice(0, 3),
    };
  }
  return {
    slotType: 'explore',
    reason: freshnessScore >= 4 ? 'Sách mới nhập để bạn khám phá thêm' : 'Gợi ý mới giúp mở rộng chủ đề đọc',
    tags: Array.from(new Set(['Khám phá', ...tags])).slice(0, 3),
  };
}

/** Score all eligible catalog books and split into For-You pools. */
export function scoreCandidates(
  profile: PatronProfile,
  catalog: CatalogBook[],
  trending: TrendingBookStat[] = [],
  coBorrowed: CoBorrowStat[] = [],
  excludeIds: Set<string> = new Set(),
  nowMs = Date.now(),
): ScoredBook[] {
  const trendingMap = new Map<string, number>();
  let maxTrending = 0;
  for (const t of trending) {
    const decayed = (t.borrow_count || 0) * timeDecay(ageInDays(t.last_borrowed_at, nowMs), 21);
    trendingMap.set(t.book_id, decayed);
    if (decayed > maxTrending) maxTrending = decayed;
  }

  const coMap = new Map<string, number>();
  let maxCo = 0;
  for (const c of coBorrowed) {
    const cnt = c.co_borrow_count || 0;
    coMap.set(c.book_id, cnt);
    if (cnt > maxCo) maxCo = cnt;
  }

  const maxCat = Math.max(1, ...Array.from(profile.categoryWeights.values()).filter((v) => v > 0));
  const maxAuth = Math.max(1, ...Array.from(profile.authorWeights.values()).filter((v) => v > 0));
  const isColdStart = profile.totalSignalWeight < 1;

  const scored: ScoredBook[] = [];
  for (const book of catalog) {
    const id = book.id || '';
    const isbn = normIsbn(book.isbn);
    if (!id) continue;
    if (excludeIds.has(id)) continue;
    if (profile.borrowedBookIds.has(id) || (isbn && profile.borrowedIsbns.has(isbn))) continue;
    if (profile.dismissedBookIds.has(id)) continue;
    if (book.available_copies != null && book.available_copies <= 0) continue;

    const catKey = norm(primaryCategory(book));
    const authKey = norm(book.author);
    const langKey = norm(book.language);

    const catW = catKey ? Math.max(0, profile.categoryWeights.get(catKey) || 0) : 0;
    const authW = authKey ? Math.max(0, profile.authorWeights.get(authKey) || 0) : 0;
    const langW = langKey ? Math.max(0, profile.languageWeights.get(langKey) || 0) : 0;

    // 1. Personal interest (0–40)
    const personalScore = isColdStart
      ? 0
      : Math.min(40, (catW / maxCat) * 22 + (authW / maxAuth) * 14 + (langW > 0 ? 4 : 0));

    // 2. Collaborative / co-borrow (0–25)
    const coRaw = coMap.get(id) || 0;
    const collabScore = maxCo > 0 ? Math.min(25, (coRaw / maxCo) * 25) : 0;

    // 3. Trending + rating (0–20)
    const trendRaw = trendingMap.get(id) || 0;
    const trendPart = maxTrending > 0 ? (trendRaw / maxTrending) * 15 : 0;
    const ratingNum = Number(book.average_rating ?? 0);
    const ratingPart = Number.isFinite(ratingNum) && ratingNum > 0 ? Math.min(5, (ratingNum / 5) * 5) : 0;
    const trendingScore = Math.min(20, trendPart + ratingPart);

    // 4. Availability (0–10)
    let availabilityScore = 4;
    if (book.total_copies && book.available_copies != null) {
      const ratio = book.available_copies / Math.max(1, book.total_copies);
      availabilityScore = ratio > 0.5 ? 10 : book.available_copies === 1 ? 2 : 6;
    }

    // 5. Freshness (0–5)
    const bookAgeDays = book.created_at ? ageInDays(book.created_at, nowMs) : 999;
    const freshnessScore = bookAgeDays <= 30 ? 5 : bookAgeDays <= 90 ? 2 : 0;

    // Anti-fatigue penalty when repeatedly shown without click
    const impressions = profile.impressionCounts.get(id) || 0;
    const fatiguePenalty = impressions >= IMPRESSION_FATIGUE_THRESHOLD ? Math.min(18, (impressions - 2) * 4) : 0;

    const totalScore = Math.max(
      1,
      Math.round((personalScore + collabScore + trendingScore + availabilityScore + freshnessScore - fatiguePenalty) * 10) / 10,
    );

    const { slotType, reason, tags } = classifyAndReason(
      book,
      personalScore,
      collabScore,
      trendingScore,
      freshnessScore,
      isColdStart,
      profile.likedBookIds.size > 0,
    );

    scored.push({
      book,
      slotType,
      totalScore,
      personalScore,
      collabScore,
      trendingScore,
      availabilityScore,
      freshnessScore,
      reason,
      tags,
    });
  }

  scored.sort((a, b) => b.totalScore - a.totalScore);
  return scored;
}

/** Mix pools in TikTok-like 65/20/15 ratio and prevent consecutive repetition. */
export function rerankWithDiversity(scored: ScoredBook[], limit = 12, offset = 0): ScoredBook[] {
  const personalized = scored.filter((s) => s.slotType === 'personalized');
  const socialTrending = scored.filter((s) => s.slotType === 'cohort' || s.slotType === 'trending');
  const explore = scored.filter((s) => s.slotType === 'explore');

  const targetTotal = Math.max(1, offset + limit);
  const targetPersonalized = Math.round(targetTotal * SLOT_RATIOS.personalized);
  const targetSocial = Math.round(targetTotal * SLOT_RATIOS.socialOrTrending);
  const targetExplore = Math.max(1, targetTotal - targetPersonalized - targetSocial);

  const queues: Array<{ items: ScoredBook[]; remaining: number }> = [
    { items: [...personalized], remaining: targetPersonalized },
    { items: [...socialTrending], remaining: targetSocial },
    { items: [...explore], remaining: targetExplore },
  ];

  const pickedIds = new Set<string>();
  const mixed: ScoredBook[] = [];

  const canPlace = (item: ScoredBook): boolean => {
    const auth = norm(item.book.author);
    const cat = norm(primaryCategory(item.book));
    if (auth && mixed.length >= MAX_CONSECUTIVE_SAME_AUTHOR) {
      const tail = mixed.slice(-MAX_CONSECUTIVE_SAME_AUTHOR);
      if (tail.every((t) => norm(t.book.author) === auth)) return false;
    }
    if (cat && mixed.length >= MAX_CONSECUTIVE_SAME_CATEGORY) {
      const tail = mixed.slice(-MAX_CONSECUTIVE_SAME_CATEGORY);
      if (tail.every((t) => norm(primaryCategory(t.book)) === cat)) return false;
    }
    return true;
  };

  // Weighted interleaving: P, P, S, P, P, E pattern
  const pattern = [0, 0, 1, 0, 0, 2];
  let cursor = 0;
  let guard = 0;
  while (mixed.length < targetTotal && guard < targetTotal * 6) {
    guard += 1;
    const pref = pattern[cursor % pattern.length];
    cursor += 1;

    const candidateQueues = [queues[pref], ...queues.filter((_, idx) => idx !== pref)];
    let placed = false;

    for (const q of candidateQueues) {
      if (q.remaining <= 0 || q.items.length === 0) continue;
      const idx = q.items.findIndex((item) => !pickedIds.has(item.book.id || '') && canPlace(item));
      if (idx !== -1) {
        const [item] = q.items.splice(idx, 1);
        pickedIds.add(item.book.id || '');
        q.remaining -= 1;
        mixed.push(item);
        placed = true;
        break;
      }
    }

    if (!placed) {
      const fallback = scored.find((item) => !pickedIds.has(item.book.id || '') && canPlace(item));
      if (fallback) {
        pickedIds.add(fallback.book.id || '');
        mixed.push(fallback);
      } else {
        const anyLeft = scored.find((item) => !pickedIds.has(item.book.id || ''));
        if (!anyLeft) break;
        pickedIds.add(anyLeft.book.id || '');
        mixed.push(anyLeft);
      }
    }
  }

  return mixed.slice(offset, offset + limit);
}

/** Produce the final API-ready recommendation list with slot metadata. */
export function buildForYouFeed(options: FeedOptions): {
  recommendations: BookRecommendation[];
  totalCandidates: number;
  hasMore: boolean;
} {
  const limit = Math.min(50, Math.max(1, options.limit ?? 12));
  const offset = Math.max(0, options.offset ?? 0);
  const excludeSet = new Set(options.excludeIds || []);
  const nowMs = options.nowMs ?? Date.now();

  const profile = buildPatronProfile(options.catalog, options.history, options.events, nowMs);
  const scored = scoreCandidates(
    profile,
    options.catalog,
    options.trending || [],
    options.coBorrowed || [],
    excludeSet,
    nowMs,
  );
  const picked = rerankWithDiversity(scored, limit, offset);

  const recommendations: BookRecommendation[] = picked.map((item) => ({
    book_id: item.book.id || '',
    isbn: item.book.isbn || '',
    title: item.book.title || 'Không rõ tên',
    author: item.book.author || 'Không rõ',
    cover_url: item.book.cover_url || '',
    category: primaryCategory(item.book),
    reason: item.reason,
    relevance_score: Math.min(100, Math.max(10, Math.round(item.totalScore))),
    slot_type: item.slotType,
    tags: item.tags,
    score_breakdown: {
      personal: Math.round(item.personalScore * 10) / 10,
      collab: Math.round(item.collabScore * 10) / 10,
      trending: Math.round(item.trendingScore * 10) / 10,
      availability: Math.round(item.availabilityScore * 10) / 10,
      freshness: Math.round(item.freshnessScore * 10) / 10,
    },
  }));

  return {
    recommendations,
    totalCandidates: scored.length,
    hasMore: offset + recommendations.length < scored.length,
  };
}
