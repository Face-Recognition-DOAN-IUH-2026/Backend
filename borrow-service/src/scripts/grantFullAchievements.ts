import 'reflect-metadata';
import { AppDataSource } from '../data-source';
import { AchievementDefinition } from '../entities/AchievementDefinition';
import { AchievementEvent } from '../entities/AchievementEvent';
import { AchievementUnlock } from '../entities/AchievementUnlock';
import { UserAchievement } from '../entities/UserAchievement';
import { lookupPatronByStudentCode } from '../clients/UserServiceClient';
import { patronSummary } from '../utils/patron';

const SHOWCASE_ORDER: Record<string, number> = {
  ON_TIME_MASTER: 1,
  KNOWLEDGE_BOOKWORM: 2,
  TRUST_GUARDIAN: 3,
};

async function main() {
  const studentCode = process.argv[2] || '22680100';
  await AppDataSource.initialize();

  try {
    const patronRaw = await lookupPatronByStudentCode(studentCode);
    const patron = patronSummary(patronRaw);
    const userId = patron.id;
    console.log(`Found patron ${patron.full_name} (${studentCode}) -> userId=${userId}`);

    const defRepo = AppDataSource.getRepository(AchievementDefinition);
    const uaRepo = AppDataSource.getRepository(UserAchievement);
    const unlockRepo = AppDataSource.getRepository(AchievementUnlock);
    const eventRepo = AppDataSource.getRepository(AchievementEvent);

    const defs = await defRepo.find({ where: { isActive: true } });
    const now = new Date();

    for (const def of defs) {
      const tiers = [...(def.tiers || [])].sort((a, b) => a.target - b.target);
      const maxTarget = tiers[tiers.length - 1]?.target ?? 50;
      const seasonId = def.isSeasonal && def.seasonConfig?.seasonId ? def.seasonConfig.seasonId : 'GLOBAL';

      let ua = await uaRepo.findOne({ where: { userId, achievementCode: def.code } });
      if (!ua) {
        ua = uaRepo.create({ userId, achievementCode: def.code });
      }

      ua.currentTier = 'diamond';
      ua.currentValue = maxTarget;
      ua.targetValue = maxTarget;
      ua.status = def.code === 'ON_TIME_MASTER' || def.code === 'TRUST_GUARDIAN' ? 'ACTIVE' : 'UNLOCKED';
      ua.streakCount = def.code === 'ON_TIME_MASTER' ? maxTarget : 0;
      ua.bestStreak = def.code === 'ON_TIME_MASTER' ? maxTarget : 0;
      ua.lastQualifiedAt = now;
      ua.unlockedAt = ua.unlockedAt || now;
      ua.riskSince = null;
      ua.isShowcased = Boolean(SHOWCASE_ORDER[def.code]);
      ua.showcaseOrder = SHOWCASE_ORDER[def.code] ?? null;
      ua.metadata = { seededFull: true, season_id: seasonId };
      await uaRepo.save(ua);

      const eventId = `SEED_FULL:${userId}:${def.code}`;
      if (!(await eventRepo.findOne({ where: { eventId } }))) {
        await eventRepo.save(
          eventRepo.create({
            eventId,
            userId,
            achievementCode: def.code,
            sourceType: 'ADMIN_SEED',
            sourceId: studentCode,
            eventType: 'SEED_FULL',
            deltaValue: maxTarget,
            metadata: { tier: 'diamond' },
          }),
        );
      }

      for (const t of tiers) {
        const existsUnlock = await unlockRepo.findOne({
          where: { userId, achievementCode: def.code, tier: t.tier, seasonId },
        });
        if (!existsUnlock) {
          await unlockRepo.save(
            unlockRepo.create({
              userId,
              achievementCode: def.code,
              tier: t.tier,
              seasonId,
              eventId,
              definitionVersion: def.definitionVersion,
            }),
          );
        }
      }
      console.log(`Granted diamond tier for ${def.code} (${maxTarget}/${maxTarget})`);
    }

    console.log(`Done! Patron ${studentCode} now has full Diamond achievements.`);
  } finally {
    await AppDataSource.destroy();
  }
}

main().catch((err) => {
  console.error('grantFullAchievements failed:', err);
  process.exit(1);
});
