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
  res.json(await aiService.recommendBooks(req.user!.token || '', req.params.studentCode));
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
