import { EntityManager, OptimisticLockVersionMismatchError } from 'typeorm';
import { AppDataSource } from '../data-source';
import { AchievementDefinition } from '../entities/AchievementDefinition';
import { AchievementEvent } from '../entities/AchievementEvent';
import { AchievementNotification } from '../entities/AchievementNotification';
import { AchievementUnlock } from '../entities/AchievementUnlock';
import { UserAchievement } from '../entities/UserAchievement';
import { UserReadingSession } from '../entities/UserReadingSession';
import { borrowTrustService } from '../services/BorrowTrustService';
import { validateBookReturnedEvent, validateNightReadingSession } from './EventValidator';
import { evaluateBookReturnForAchievement, resolveTierAndNextTarget } from './RuleEngine';
import { BookReturnedEventPayload, ReadingSessionEventPayload } from './types';

async function withOptimisticRetry<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt += 1;
      if (err instanceof OptimisticLockVersionMismatchError && attempt < maxRetries) {
        continue;
      }
      throw err;
    }
  }
}

async function ensureUserAchievement(
  manager: EntityManager,
  userId: string,
  def: AchievementDefinition,
): Promise<UserAchievement> {
  const repo = manager.getRepository(UserAchievement);
  const existing = await repo.findOne({ where: { userId, achievementCode: def.code } });
  if (existing) return existing;

  const firstTarget = [...(def.tiers || [])].sort((a, b) => a.target - b.target)[0]?.target ?? 1;
  const created = repo.create({
    userId,
    achievementCode: def.code,
    currentTier: null,
    currentValue: 0,
    targetValue: firstTarget,
    status: 'LOCKED',
    streakCount: 0,
    bestStreak: 0,
    metadata: {},
  });
  return repo.save(created);
}

/** Xử lý sự kiện trả sách qua ProgressEngine & RuleEngine (idempotent + optimistic locking). */
export async function processBookReturnedEvent(payload: BookReturnedEventPayload): Promise<void> {
  const validated = validateBookReturnedEvent(payload);
  if (!validated.valid) return;

  const trust = await borrowTrustService.assessPatron(payload.userId);
  const defs = await AppDataSource.getRepository(AchievementDefinition).find({ where: { isActive: true } });

  for (const def of defs) {
    if (def.code === 'NIGHT_READER') continue;
    const perBadgeEventId = `${payload.eventId}:${def.code}`;

    await withOptimisticRetry(async () => {
      await AppDataSource.transaction(async (manager) => {
        const eventRepo = manager.getRepository(AchievementEvent);
        const alreadyProcessed = await eventRepo.findOne({ where: { eventId: perBadgeEventId } });
        if (alreadyProcessed) return;

        const ua = await ensureUserAchievement(manager, payload.userId, def);
        const unlocks = await manager.getRepository(AchievementUnlock).find({
          where: { userId: payload.userId, achievementCode: def.code },
        });
        const unlockedKeys = new Set(unlocks.map((u) => `${u.tier}:${u.seasonId}`));

        const evalRes = evaluateBookReturnForAchievement(def, ua, payload, validated, trust, unlockedKeys);

        ua.currentValue = evalRes.nextValue;
        ua.targetValue = evalRes.nextTargetValue;
        ua.currentTier = evalRes.nextTier;
        ua.status = evalRes.nextStatus;
        ua.streakCount = evalRes.nextStreakCount;
        ua.bestStreak = evalRes.nextBestStreak;
        ua.graceUsedAt = evalRes.graceUsedAt;
        ua.riskSince = evalRes.riskSince;
        ua.recoveredAt = evalRes.recoveredAt;
        ua.lastQualifiedAt = evalRes.lastQualifiedAt;
        ua.metadata = evalRes.metadata;
        if (evalRes.newlyReachedTiers.length > 0 && !ua.unlockedAt) {
          ua.unlockedAt = new Date();
        }

        await manager.getRepository(UserAchievement).save(ua);

        await eventRepo.save(
          eventRepo.create({
            eventId: perBadgeEventId,
            userId: payload.userId,
            achievementCode: def.code,
            sourceType: 'BORROW_RECORD',
            sourceId: payload.borrowRecordId,
            eventType: 'BOOK_RETURNED',
            deltaValue: evalRes.deltaValue,
            metadata: {
              isOnTime: validated.isOnTime,
              lateDays: validated.lateDays,
              isDamaged: validated.isDamaged,
              nextStatus: evalRes.nextStatus,
            },
          }),
        );

        for (const tier of evalRes.newlyReachedTiers) {
          await manager.getRepository(AchievementUnlock).save(
            manager.getRepository(AchievementUnlock).create({
              userId: payload.userId,
              achievementCode: def.code,
              tier,
              seasonId: evalRes.seasonId,
              eventId: perBadgeEventId,
              definitionVersion: def.definitionVersion,
            }),
          );
          await manager.getRepository(AchievementNotification).save(
            manager.getRepository(AchievementNotification).create({
              userId: payload.userId,
              achievementCode: def.code,
              tier,
              type: 'TIER_UNLOCKED',
              status: 'PENDING',
            }),
          );
        }
      });
    });
  }
}

/** Xử lý phiên đọc đêm hợp lệ cho huy chương NIGHT_READER. */
export async function processNightReadingSessionEvent(payload: ReadingSessionEventPayload): Promise<{ accepted: boolean; reason?: string }> {
  const check = validateNightReadingSession(payload);
  if (!check.valid) return { accepted: false, reason: check.reason };

  const trust = await borrowTrustService.assessPatron(payload.userId);
  if (trust.stats.overdue_borrows > 0) {
    return { accepted: false, reason: 'Có sách quá hạn chưa trả — hãy hoàn tất trả sách trước' };
  }

  const def = await AppDataSource.getRepository(AchievementDefinition).findOne({
    where: { code: 'NIGHT_READER', isActive: true },
  });
  if (!def) return { accepted: false, reason: 'NIGHT_READER definition missing' };

  const perBadgeEventId = `${payload.eventId}:NIGHT_READER`;

  let accepted = false;
  await withOptimisticRetry(async () => {
    await AppDataSource.transaction(async (manager) => {
      const eventRepo = manager.getRepository(AchievementEvent);
      if (await eventRepo.findOne({ where: { eventId: perBadgeEventId } })) {
        return;
      }

      const sessionRepo = manager.getRepository(UserReadingSession);
      const existingSession = await sessionRepo.findOne({
        where: { userId: payload.userId, sessionDate: payload.sessionDate },
      });
      if (existingSession) {
        return;
      }

      await sessionRepo.save(
        sessionRepo.create({
          userId: payload.userId,
          bookId: payload.bookId || null,
          sessionDate: payload.sessionDate,
          startedAt: new Date(payload.startedAt),
          durationSec: payload.durationSec,
          source: payload.source || 'APP_SUMMARY',
        }),
      );
      accepted = true;

      const ua = await ensureUserAchievement(manager, payload.userId, def);
      const unlocks = await manager.getRepository(AchievementUnlock).find({
        where: { userId: payload.userId, achievementCode: def.code },
      });
      const unlockedKeys = new Set(unlocks.map((u) => `${u.tier}:${u.seasonId}`));

      ua.currentValue += 1;
      ua.lastQualifiedAt = new Date();
      const { currentTier, nextTarget, reachedTiers } = resolveTierAndNextTarget(ua.currentValue, def.tiers || []);
      ua.currentTier = currentTier;
      ua.targetValue = nextTarget;
      ua.status = currentTier ? 'UNLOCKED' : 'IN_PROGRESS';

      const newTiers = reachedTiers.filter((t) => !unlockedKeys.has(`${t}:GLOBAL`));
      if (newTiers.length > 0 && !ua.unlockedAt) ua.unlockedAt = new Date();

      await manager.getRepository(UserAchievement).save(ua);

      await eventRepo.save(
        eventRepo.create({
          eventId: perBadgeEventId,
          userId: payload.userId,
          achievementCode: def.code,
          sourceType: 'READING_SESSION',
          sourceId: payload.sessionDate,
          eventType: 'READING_SESSION',
          deltaValue: 1,
          metadata: { durationSec: payload.durationSec },
        }),
      );

      for (const tier of newTiers) {
        await manager.getRepository(AchievementUnlock).save(
          manager.getRepository(AchievementUnlock).create({
            userId: payload.userId,
            achievementCode: def.code,
            tier,
            seasonId: 'GLOBAL',
            eventId: perBadgeEventId,
            definitionVersion: def.definitionVersion,
          }),
        );
        await manager.getRepository(AchievementNotification).save(
          manager.getRepository(AchievementNotification).create({
            userId: payload.userId,
            achievementCode: def.code,
            tier,
            type: 'TIER_UNLOCKED',
            status: 'PENDING',
          }),
        );
      }
    });
  });

  return { accepted };
}
