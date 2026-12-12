import express from 'express';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { config } from '../../config';

/**
 * Prioritize authenticated user ID over IP to avoid shared campus WiFi / NAT blocking.
 */
const userOrIpKeyGenerator = (req: express.Request): string => {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    try {
      const decoded = jwt.decode(authHeader.split(' ')[1]) as any;
      if (decoded?.sub || decoded?.id || decoded?.email) {
        return `user:${decoded.sub || decoded.id || decoded.email}`;
      }
    } catch {}
  } else if (req.cookies?.access_token) {
    try {
      const decoded = jwt.decode(req.cookies.access_token) as any;
      if (decoded?.sub || decoded?.id || decoded?.email) {
        return `user:${decoded.sub || decoded.id || decoded.email}`;
      }
    } catch {}
  }
  return req.ip || 'unknown';
};

export const globalLimiter = rateLimit({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.max,
  keyGenerator: userOrIpKeyGenerator,
  validate: { keyGeneratorIpFallback: false },
  skip: (req) => {
    if (config.nodeEnv === 'production') return false;
    return [
      '/api/auth/login',
      '/api/auth/refresh',
      '/api/patrons/login',
    ].some((path) => req.path === path);
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests', detail: 'Vượt quá giới hạn request, vui lòng thử lại sau' },
});

export const authLimiter = rateLimit({
  windowMs: config.nodeEnv === 'production' ? 15 * 60 * 1000 : 60 * 1000,
  max: config.nodeEnv === 'production' ? 20 : 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts', detail: 'Quá nhiều lần đăng nhập, vui lòng thử lại sau' },
});

export const faceLimiter = rateLimit({
  windowMs: config.faceRateLimit?.windowMs ?? 60_000,
  max: config.faceRateLimit?.max ?? 120,
  skip: (req) => config.nodeEnv !== 'production' || req.method === 'GET' || req.method === 'OPTIONS',
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many face recognition attempts', detail: 'Quá nhiều lần nhận diện, vui lòng thử lại sau' },
});

export const errorReportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many error reports', detail: 'Quá nhiều báo lỗi, vui lòng thử lại sau' },
});

export const patronAiLimiter = rateLimit({
  windowMs: 60000,
  max: 60,
  message: { error: 'Too many requests from patron' },
});

export const staffAiLimiter = rateLimit({
  windowMs: 60000,
  max: 120,
  message: { error: 'Too many requests from staff' },
});

export const adminAiLimiter = rateLimit({
  windowMs: 60000,
  max: 200,
  message: { error: 'Too many requests from admin' },
});
