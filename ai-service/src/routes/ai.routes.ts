import { Router, Response, NextFunction } from 'express';
import { createAuth } from '../../../shared/auth';
import type { AuthRequest } from '../../../shared/auth/types';
import { config } from '../config';
import { aiService } from '../services/AiService';
import { getToolDefsForRole } from '../tools/registry';

const auth = createAuth({
  jwtSecret: config.jwtSecret,
  jwtAudience: config.jwtAudience,
  jwtIssuer: config.jwtIssuer,
});

const router = Router();

const asyncHandler = (
  fn: (req: AuthRequest, res: Response, next: NextFunction) => Promise<void>,
) => (req: AuthRequest, res: Response, next: NextFunction) => {
  fn(req, res, next).catch(next);
};

router.use(auth);

router.get('/recommendations/patron/:studentCode', asyncHandler(async (req, res) => {
  const limit = req.query.limit ? Number(req.query.limit) : undefined;
  const offset = req.query.offset ? Number(req.query.offset) : undefined;
  const excludeIds = typeof req.query.excludeIds === 'string' && req.query.excludeIds.trim()
    ? req.query.excludeIds.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;
  const hasOptions = Number.isFinite(limit) || Number.isFinite(offset) || (excludeIds && excludeIds.length > 0);
  if (hasOptions) {
    res.json(await aiService.recommendBooks(req.user!.token || '', req.params.studentCode, {
      limit: Number.isFinite(limit) ? limit : undefined,
      offset: Number.isFinite(offset) ? offset : undefined,
      excludeIds,
    }));
    return;
  }
  res.json(await aiService.recommendBooks(req.user!.token || '', req.params.studentCode));
}));

router.post('/recommendations/events', asyncHandler(async (req, res) => {
  res.status(201).json(await aiService.recordRecommendationEvents(req.body));
}));

router.get('/tools', asyncHandler(async (req, res) => {
  const role = req.user?.role || 'patron';
  const tools = getToolDefsForRole(role);
  const toolSummary = tools.map((t) => ({
    name: t.name,
    description: t.description,
  }));
  res.json(toolSummary);
}));

export default router;
