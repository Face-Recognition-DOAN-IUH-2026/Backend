import { In, LessThan } from 'typeorm';
import { AppDataSource } from '../data-source';
import { AchievementDefinition } from '../entities/AchievementDefinition';
import { AchievementEvent } from '../entities/AchievementEvent';
import { AchievementNotification } from '../entities/AchievementNotification';
import { AchievementUnlock } from '../entities/AchievementUnlock';
import { UserAchievement } from '../entities/UserAchievement';
import { BorrowRecord } from '../entities/BorrowRecord';
import { Book } from '../entities/Book';
import { borrowTrustService } from '../services/BorrowTrustService';
import { HttpError } from '../../../shared/error-handler';
import { computeNudgeScore, computeRecommendedAction } from './NudgeEngine';
import { processBookReturnedEvent, processNightReadingSessionEvent } from './AchievementProcessor';

export class AchievementService {
  private buildAssetRefs(code: string, tier: string | null) {
    const folder = code.toLowerCase();
    const resolvedTier = tier || 'bronze';
    return {
      icon2d: `achievements/badges/${folder}/${resolvedTier}.webp`,
      model3d: `achievements/badges/${folder}/model.glb`,
      unlockLottie: 'achievements/animations/unlock.json',
    };
  }

  /** Đồng bộ 1 lần lịch sử mượn/trả cũ từ borrow_records khi người dùng lần đầu mở Thành tựu. */
  private async ensureBackfilled(userId: string): Promise<void> {
    const uaCount = await AppDataSource.getRepository(UserAchievement).count({ where: { userId } });
    if (uaCount > 0) return;

    const returnedRecords = await AppDataSource.getRepository(BorrowRecord).find({
      where: { patronId: userId, status: 'returned' as any },
      relations: { book: true },
      order: { returnAt: 'ASC', borrowAt: 'ASC' },
      take: 200,
    });

    for (const r of returnedRecords) {
      await processBookReturnedEvent({
        eventId: `BACKFILL:${r.id}`,
        userId,
        borrowRecordId: r.id,
        bookId: r.bookId,
        categories: r.book?.categories || null,
        status: r.status,
        borrowAt: (r.borrowAt ? new Date(r.borrowAt) : new Date()).toISOString(),
        dueAt: (r.dueAt ? new Date(r.dueAt) : new Date()).toISOString(),
        returnAt: (r.returnAt ? new Date(r.returnAt) : new Date()).toISOString(),
        returnCondition: r.returnCondition || null,
        fineAmount: Number(r.fineAmount || 0),
        damageFee: Number(r.damageFee || 0),
      });
    }
  }

  /** Lấy tổng quan thành tựu, Featured Badge, NudgeScore, Priority Override và thông báo mới mở khóa. */
  async getOverview(userId: string) {
    await this.ensureBackfilled(userId);
    const defRepo = AppDataSource.getRepository(AchievementDefinition);
    const uaRepo = AppDataSource.getRepository(UserAchievement);
    const notifRepo = AppDataSource.getRepository(AchievementNotification);
    const unlockRepo = AppDataSource.getRepository(AchievementUnlock);

    const [defs, userRows, pendingNotifs, unlocks, trust] = await Promise.all([
      defRepo.find({ where: { isActive: true }, order: { code: 'ASC' } }),
      uaRepo.find({ where: { userId } }),
      notifRepo.find({ where: { userId, status: 'PENDING' }, order: { createdAt: 'ASC' } }),
      unlockRepo.find({ where: { userId }, order: { unlockedAt: 'DESC' } }),
      borrowTrustService.assessPatron(userId),
    ]);

    const uaMap = new Map(userRows.map((u) => [u.achievementCode, u]));
    const definitionVersion = defs.reduce((acc, d) => Math.max(acc, d.definitionVersion || 1), 1);

    const riskFactor =
      trust.stats.overdue_borrows > 0
        ? 0.9
        : trust.trust_level === 'restricted'
          ? 0.75
          : trust.trust_level === 'warning'
            ? 0.4
            : 0;

    const items = defs.map((def) => {
      const ua = uaMap.get(def.code);
      const firstTarget = [...(def.tiers || [])].sort((a, b) => a.target - b.target)[0]?.target ?? 1;
      const currentValue = ua?.currentValue ?? 0;
      const targetValue = ua?.targetValue || firstTarget;
      const status =
        def.code === 'TRUST_GUARDIAN' && trust.trust_level !== 'good'
          ? 'AT_RISK'
          : (ua?.status ?? 'LOCKED');

      const progressPct = targetValue > 0 ? Math.min(100, Math.round((currentValue / targetValue) * 100)) : 0;
      const progressRatio = targetValue > 0 ? Math.min(1, currentValue / targetValue) : 0;
      const urgency =
        status === 'AT_RISK' || status === 'PAUSED'
          ? 0.95
          : def.isSeasonal
            ? 0.85
            : trust.stats.due_soon_borrows > 0
              ? 0.7
              : 0.3;
      const feasibility = trust.recommended_max_books > trust.stats.active_borrows ? 0.9 : 0.4;
      const intentFit = currentValue > 0 ? 0.8 : 0.4;

      const nudgeScore = computeNudgeScore({
        progressRatio,
        urgency,
        feasibility,
        intentFit,
        riskFactor,
      });

      const currentTier = ua?.currentTier ?? null;
      return {
        code: def.code,
        group: def.groupName,
        name: def.name,
        description: def.description,
        tiers: def.tiers,
        isSeasonal: def.isSeasonal,
        seasonConfig: def.seasonConfig,
        currentTier,
        currentValue,
        targetValue,
        progressPct,
        status,
        streakCount: ua?.streakCount ?? 0,
        bestStreak: ua?.bestStreak ?? 0,
        isShowcased: ua?.isShowcased ?? false,
        showcaseOrder: ua?.showcaseOrder ?? null,
        nudgeScore,
        assets: this.buildAssetRefs(def.code, currentTier),
      };
    });

    const unlockedCount = items.filter((i) => Boolean(i.currentTier)).length;
    const inProgressCount = items.filter((i) => !i.currentTier && i.currentValue > 0).length;
    const atRiskCount = items.filter((i) => i.status === 'AT_RISK' || i.status === 'PAUSED').length;

    const featured =
      [...items]
        .filter((i) => i.currentValue < i.targetValue || i.status === 'AT_RISK')
        .sort((a, b) => b.nudgeScore - a.nudgeScore)[0] ?? items[0] ?? null;

    const recommendedAction = computeRecommendedAction(
      trust,
      featured
        ? {
            code: featured.code,
            name: featured.name,
            currentValue: featured.currentValue,
            targetValue: featured.targetValue,
          }
        : null,
    );

    const showcase = items
      .filter((i) => i.isShowcased)
      .sort((a, b) => (a.showcaseOrder ?? 99) - (b.showcaseOrder ?? 99));

    return {
      summary: {
        total: items.length,
        unlocked: unlockedCount,
        inProgress: inProgressCount,
        atRisk: atRiskCount,
        totalTierUnlocks: unlocks.length,
      },
      trustSummary: {
        trust_score: trust.trust_score,
        trust_level: trust.trust_level,
        trust_label: trust.trust_label,
        overdue_borrows: trust.stats.overdue_borrows,
        due_soon_borrows: trust.stats.due_soon_borrows,
      },
      featuredAchievement: featured
        ? {
            code: featured.code,
            name: featured.name,
            progress: featured.progressPct,
            status: featured.status,
            nudgeScore: featured.nudgeScore,
            currentTier: featured.currentTier,
          }
        : null,
      recommendedAction,
      newlyUnlocked: pendingNotifs.map((n) => ({
        notificationId: n.id,
        code: n.achievementCode,
        tier: n.tier,
        type: n.type,
        createdAt: n.createdAt,
        assets: this.buildAssetRefs(n.achievementCode, n.tier),
      })),
      showcase,
      items,
      definitionVersion,
      timestamp: new Date().toISOString(),
    };
  }

  /** Chi tiết 1 huy chương theo mã. */
  async getDetail(userId: string, code: string) {
    const def = await AppDataSource.getRepository(AchievementDefinition).findOne({
      where: { code: code.toUpperCase() },
    });
    if (!def) throw new HttpError(404, 'Không tìm thấy huy chương');

    const [ua, unlocks, events, trust] = await Promise.all([
      AppDataSource.getRepository(UserAchievement).findOne({
        where: { userId, achievementCode: def.code },
      }),
      AppDataSource.getRepository(AchievementUnlock).find({
        where: { userId, achievementCode: def.code },
        order: { unlockedAt: 'DESC' },
      }),
      AppDataSource.getRepository(AchievementEvent).find({
        where: { userId, achievementCode: def.code },
        order: { createdAt: 'DESC' },
        take: 15,
      }),
      borrowTrustService.assessPatron(userId),
    ]);

    const firstTarget = [...(def.tiers || [])].sort((a, b) => a.target - b.target)[0]?.target ?? 1;

    const meta = ua?.metadata || {};
    const completedGenres: string[] | undefined =
      def.code === 'GENRE_EXPLORER' && Array.isArray(meta.unique_genres)
        ? meta.unique_genres
        : undefined;
    const completedDates: string[] | undefined =
      def.code === 'NIGHT_READER' && Array.isArray(meta.evening_dates)
        ? meta.evening_dates
        : undefined;

    let completedBooks: Array<{ id: string; title: string; categories: string | null }> | undefined;
    if (def.code === 'KNOWLEDGE_BOOKWORM' && Array.isArray(meta.unique_book_ids) && meta.unique_book_ids.length > 0) {
      const books = await AppDataSource.getRepository(Book).find({
        where: { id: In(meta.unique_book_ids) },
        select: ['id', 'title', 'categories'],
      });
      const bookMap = new Map(books.map((b) => [b.id, b]));
      completedBooks = meta.unique_book_ids
        .map((bid: string) => bookMap.get(bid))
        .filter((b: Book | undefined): b is Book => Boolean(b))
        .map((b: Book) => ({ id: b.id, title: b.title, categories: b.categories ?? null }));
    }

    return {
      code: def.code,
      group: def.groupName,
      name: def.name,
      description: def.description,
      tiers: def.tiers,
      isSeasonal: def.isSeasonal,
      seasonConfig: def.seasonConfig,
      definitionVersion: def.definitionVersion,
      currentTier: ua?.currentTier ?? null,
      currentValue: ua?.currentValue ?? 0,
      targetValue: ua?.targetValue || firstTarget,
      status:
        def.code === 'TRUST_GUARDIAN' && trust.trust_level !== 'good'
          ? 'AT_RISK'
          : (ua?.status ?? 'LOCKED'),
      streakCount: ua?.streakCount ?? 0,
      bestStreak: ua?.bestStreak ?? 0,
      isShowcased: ua?.isShowcased ?? false,
      showcaseOrder: ua?.showcaseOrder ?? null,
      lastQualifiedAt: ua?.lastQualifiedAt ?? null,
      unlockedAt: ua?.unlockedAt ?? null,
      riskSince: ua?.riskSince ?? null,
      recoveredAt: ua?.recoveredAt ?? null,
      progressDetails: {
        ...(completedGenres ? { completedGenres } : {}),
        ...(completedBooks ? { completedBooks } : {}),
        ...(completedDates ? { completedDates } : {}),
      },
      unlockHistory: unlocks,
      recentEvents: events,
      assets: this.buildAssetRefs(def.code, ua?.currentTier ?? null),
    };
  }

  /** Lịch sử mở khóa và biến động có phân trang cursor. */
  async getHistory(userId: string, cursor?: string, limit = 20) {
    const safeLimit = Math.max(1, Math.min(50, limit));
    const where: any = { userId };
    if (cursor) {
      const cursorDate = new Date(cursor);
      if (!Number.isNaN(cursorDate.getTime())) {
        where.createdAt = LessThan(cursorDate);
      }
    }

    const events = await AppDataSource.getRepository(AchievementEvent).find({
      where,
      order: { createdAt: 'DESC' },
      take: safeLimit + 1,
    });

    const hasMore = events.length > safeLimit;
    const pageItems = hasMore ? events.slice(0, safeLimit) : events;
    const nextCursor = hasMore ? pageItems[pageItems.length - 1].createdAt.toISOString() : null;

    const unlocks = await AppDataSource.getRepository(AchievementUnlock).find({
      where: { userId },
      order: { unlockedAt: 'DESC' },
      take: 30,
    });

    return {
      unlocks,
      events: pageItems,
      nextCursor,
      timestamp: new Date().toISOString(),
    };
  }

  /** Đánh dấu người dùng đã xem popup mở khóa (idempotent). */
  async acknowledgeNotifications(userId: string, notificationIds: string[]) {
    if (!notificationIds.length) return { acknowledged: 0 };
    const repo = AppDataSource.getRepository(AchievementNotification);
    const rows = await repo.find({
      where: { id: In(notificationIds), userId },
    });
    const now = new Date();
    let updated = 0;
    for (const r of rows) {
      if (r.status !== 'ACKNOWLEDGED') {
        r.status = 'ACKNOWLEDGED';
        r.acknowledgedAt = now;
        await repo.save(r);
        updated += 1;
      }
    }
    return { acknowledged: updated, totalMatched: rows.length };
  }

  /** Lấy danh sách gợi ý hành động xếp hạng theo NudgeScore + Priority Override. */
  async getRecommendations(userId: string) {
    const overview = await this.getOverview(userId);
    const ranked = [...overview.items]
      .filter((i) => i.currentValue < i.targetValue || i.status === 'AT_RISK')
      .sort((a, b) => b.nudgeScore - a.nudgeScore);

    return {
      recommendedAction: overview.recommendedAction,
      recommendations: ranked,
      definitionVersion: overview.definitionVersion,
      timestamp: overview.timestamp,
    };
  }

  /** Personal Achievement Showcase: chọn tối đa 3 huy chương đã mở khóa để trưng bày. */
  async updateShowcase(userId: string, codes: string[]) {
    const uniqueCodes = [...new Set(codes.map((c) => c.toUpperCase()))];
    if (uniqueCodes.length > 3) {
      throw new HttpError(400, 'Chỉ được chọn tối đa 3 huy chương để trưng bày');
    }

    const repo = AppDataSource.getRepository(UserAchievement);
    const rows = await repo.find({ where: { userId } });

    for (const code of uniqueCodes) {
      const match = rows.find((r) => r.achievementCode === code);
      if (!match || !match.currentTier) {
        throw new HttpError(400, `Huy chương ${code} chưa được mở khóa nên không thể trưng bày`);
      }
    }

    for (const r of rows) {
      const idx = uniqueCodes.indexOf(r.achievementCode);
      r.isShowcased = idx >= 0;
      r.showcaseOrder = idx >= 0 ? idx + 1 : null;
      await repo.save(r);
    }

    return { showcase: uniqueCodes };
  }

  /** Ghi nhận phiên đọc đêm hợp lệ từ Mobile App. */
  async logNightReadingSession(
    userId: string,
    body: { bookId?: string; startedAt?: string; durationSec: number; source?: string },
  ) {
    const startedAt = body.startedAt ? new Date(body.startedAt) : new Date();
    const vnTime = new Date(startedAt.getTime() + 7 * 60 * 60 * 1000);
    const sessionDate = vnTime.toISOString().slice(0, 10);

    return processNightReadingSessionEvent({
      eventId: `READING:${userId}:${sessionDate}`,
      userId,
      bookId: body.bookId || null,
      sessionDate,
      startedAt: startedAt.toISOString(),
      durationSec: Number(body.durationSec || 0),
      source: body.source || 'APP_SUMMARY',
    });
  }
}

export const achievementService = new AchievementService();
