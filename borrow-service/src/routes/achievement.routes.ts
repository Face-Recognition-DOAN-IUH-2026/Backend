import { Router } from 'express';
import { z } from 'zod';
import { auth, AuthRequest } from '../middlewares/auth';
import { patronIdFrom } from '../utils/patron';
import { achievementService } from '../achievements/AchievementService';

const router = Router();

router.get('/me', auth, async (req: AuthRequest, res, next) => {
  try {
    const userId = patronIdFrom(req.user);
    const data = await achievementService.getOverview(userId);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.get('/me/detail/:code', auth, async (req: AuthRequest, res, next) => {
  try {
    const userId = patronIdFrom(req.user);
    const data = await achievementService.getDetail(userId, req.params.code);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.get('/me/history', auth, async (req: AuthRequest, res, next) => {
  try {
    const userId = patronIdFrom(req.user);
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 20;
    const data = await achievementService.getHistory(userId, cursor, Number.isFinite(limit) ? limit : 20);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.post('/acknowledge', auth, async (req: AuthRequest, res, next) => {
  try {
    const userId = patronIdFrom(req.user);
    const body = z
      .object({
        notificationIds: z.array(z.string().uuid()).min(1).max(50),
      })
      .parse(req.body);
    const result = await achievementService.acknowledgeNotifications(userId, body.notificationIds);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/me/recommendations', auth, async (req: AuthRequest, res, next) => {
  try {
    const userId = patronIdFrom(req.user);
    const data = await achievementService.getRecommendations(userId);
    res.json(data);
  } catch (err) {
    next(err);
  }
});

router.put('/me/showcase', auth, async (req: AuthRequest, res, next) => {
  try {
    const userId = patronIdFrom(req.user);
    const body = z
      .object({
        codes: z.array(z.string().min(1)).max(3),
      })
      .parse(req.body);
    const result = await achievementService.updateShowcase(userId, body.codes);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/reading-sessions', auth, async (req: AuthRequest, res, next) => {
  try {
    const userId = patronIdFrom(req.user);
    const body = z
      .object({
        bookId: z.string().uuid().optional(),
        startedAt: z.string().optional(),
        durationSec: z.number().int().min(1).max(86400),
        source: z.string().max(32).optional(),
      })
      .parse(req.body);
    const result = await achievementService.logNightReadingSession(userId, body);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

export default router;
