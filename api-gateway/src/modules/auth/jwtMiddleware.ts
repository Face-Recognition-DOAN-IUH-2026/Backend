import express from 'express';
import crypto from 'crypto';
import Redis from 'ioredis';
import jwt from 'jsonwebtoken';
import xss from 'xss';
import { config } from '../../config';

/** Làm sạch chuỗi đầu vào bằng bộ lọc XSS, loại bỏ toàn bộ thẻ HTML và nội dung script/style. */
export function sanitizeInput(input: string): string {
  if (!input) return '';
  return xss(input, {
    whiteList: {},
    stripIgnoreTag: true,
    stripIgnoreTagBody: ['script', 'style'],
  });
}

let blacklistRedis: Redis | null = null;

function getBlacklistRedis(): Redis | null {
  if (config.nodeEnv === 'test') return null;
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) return null;
  if (!blacklistRedis) {
    blacklistRedis = new Redis(redisUrl, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      retryStrategy: (times) => (times > 3 ? null : Math.min(times * 100, 1000)),
    });
    blacklistRedis.on('error', () => {});
  }
  return blacklistRedis;
}

/** Kiểm tra token hoặc mốc thu hồi của người dùng trên Redis (fail-open khi Redis không khả dụng). */
export async function isTokenRevoked(token: string, decoded?: any): Promise<boolean> {
  const client = getBlacklistRedis();
  if (!client || !token) return false;
  try {
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const blacklisted = await client.get(`auth:blacklist:${hash}`);
    if (blacklisted !== null) return true;

    const userId = decoded?.sub || decoded?.userId || decoded?.id;
    const iat = typeof decoded?.iat === 'number' ? decoded.iat : undefined;
    if (userId && iat) {
      const revokedVal = await client.get(`auth:revoked_before:${userId}`);
      if (revokedVal) {
        const revokedBefore = parseInt(revokedVal, 10);
        if (Number.isFinite(revokedBefore) && iat <= revokedBefore) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Middleware xác thực JWT từ header Authorization hoặc cookie access_token và gắn req.user. */
export function verifyToken(req: express.Request, res: express.Response, next: express.NextFunction) {
  let token: string | null = null;
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    token = authHeader.split(' ')[1];
  } else if (req.cookies?.access_token) {
    token = req.cookies.access_token;
  }

  if (!token) {
    res.status(401).json({ error: 'No token provided' });
    return;
  }

  try {
    const secret = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET;
    if (!secret) {
      res.status(500).json({ error: 'JWT secret not configured' });
      return;
    }
    const payload = jwt.verify(token, secret) as any;
    if (!getBlacklistRedis()) {
      (req as any).user = payload;
      next();
      return;
    }
    void isTokenRevoked(token, payload).then((revoked) => {
      if (revoked) {
        res.status(401).json({ error: 'Token has been revoked' });
        return;
      }
      (req as any).user = payload;
      next();
    });
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

const BLACKLIST_WHITELIST = new Set([
  '/api/auth/login',
  '/api/auth/refresh',
  '/api/patrons/login',
  '/healthz',
  '/api/healthz',
  '/api/health',
]);

/** Enforce Redis token blacklist for all proxied requests carrying an access token. */
export async function tokenBlacklistMiddleware(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  if (BLACKLIST_WHITELIST.has(req.path)) {
    next();
    return;
  }
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ')
    ? authHeader.split(' ')[1]
    : req.cookies?.access_token;
  if (token) {
    const decoded = jwt.decode(token) as any;
    if (await isTokenRevoked(token, decoded)) {
      res.status(401).json({ error: 'Token has been revoked' });
      return;
    }
  }
  next();
}
