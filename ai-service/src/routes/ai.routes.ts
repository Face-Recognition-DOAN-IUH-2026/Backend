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

/**
 * @swagger
 * /ai/recommendations/patron/{studentCode}:
 *   get:
 *     summary: Get AI book recommendations for a patron
 *     tags: [AI]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: studentCode
 *         required: true
 *         schema:
 *           type: string
 *         description: Patron student code
 *     responses:
 *       200:
 *         description: Successfully retrieved book recommendations
 */
router.get('/recommendations/patron/:studentCode', asyncHandler(async (req, res) => {
  res.json(await aiService.recommendBooks(req.user!.token || '', req.params.studentCode));
}));

/**
 * @swagger
 * /ai/tools:
 *   get:
 *     summary: Get available AI tools for current user role
 *     tags: [AI]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of available AI tools
 */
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
