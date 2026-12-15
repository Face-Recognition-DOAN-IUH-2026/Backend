import type { Express } from 'express';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { config } from '../../config';
import {
  authLimiter,
  faceLimiter,
  patronAiLimiter,
  staffAiLimiter,
  adminAiLimiter,
} from '../rate-limit/limiters';

const preserveOriginalPath = (_path: string, req: any) => req.originalUrl || req.url;
const stripApiPrefixFromOriginalPath = (_path: string, req: any) => {
  const originalPath = req.originalUrl || req.url;
  return originalPath.replace(/^\/api/, '') || '/';
};

import type { RequestHandler } from 'http-proxy-middleware';

export interface RealtimeProxies {
  accessProxy: RequestHandler;
  notificationProxy: RequestHandler;
}

/**
 * Registers all microservice proxy routes in exact precedence order
 * (specific routes MUST stay ahead of catch-all prefixes like `/api/patrons` and `/api/ai`).
 */
export function registerProxyRoutes(app: Express): RealtimeProxies {
  // ---- USER-SERVICE (Auth, Patron Auth, Permissions, User Info) ----
  app.use('/auth', authLimiter, createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: preserveOriginalPath,
  }));

  app.use('/api/auth/face-login', faceLimiter, createProxyMiddleware({
    target: config.services.faceRecognitionApi,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/auth', authLimiter, createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/achievements', createProxyMiddleware({
    target: config.services.borrowService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/patrons/login', authLimiter, createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/patrons/me', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/patrons/:id/password', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/patrons/:id/restore', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/patrons/:id/card', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/users/me', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: preserveOriginalPath,
  }));

  app.use('/api/permissions', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/permissions', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: preserveOriginalPath,
  }));

  // ---- BORROW-SERVICE ----
  app.use('/borrow/sepay', createProxyMiddleware({
    target: config.services.borrowService,
    changeOrigin: true,
    pathRewrite: preserveOriginalPath,
  }));

  app.use('/borrow/payments', createProxyMiddleware({
    target: config.services.borrowService,
    changeOrigin: true,
    pathRewrite: preserveOriginalPath,
  }));

  app.use('/api/borrow', createProxyMiddleware({
    target: config.services.borrowService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/library', createProxyMiddleware({
    target: config.services.borrowService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  // ---- SCHEDULE-SERVICE ----
  app.use('/api/schedules', createProxyMiddleware({
    target: config.services.scheduleService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  // ---- FACE-RECOGNITION-SERVICE ----
  app.use('/api/face', faceLimiter, createProxyMiddleware({
    target: config.services.faceRecognitionApi,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/kiosk', faceLimiter, createProxyMiddleware({
    target: config.services.faceRecognitionApi,
    changeOrigin: true,
    timeout: 60000,
    proxyTimeout: 60000,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/camera', createProxyMiddleware({
    target: config.services.faceRecognitionApi,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/tasks', createProxyMiddleware({
    target: config.services.faceRecognitionApi,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  // ---- ACCESS-SERVICE (HTTP + WebSocket) ----
  const accessProxy = createProxyMiddleware({
    target: config.services.accessService,
    changeOrigin: true,
    ws: true,
    timeout: 0,
    proxyTimeout: 0,
    pathRewrite: stripApiPrefixFromOriginalPath,
  });
  app.use('/api/access', accessProxy);

  // ---- AI-SERVICE ----
  const aiProxyOpts = {
    target: config.services.aiService,
    changeOrigin: true,
    timeout: 120000,
    proxyTimeout: 120000,
    pathRewrite: stripApiPrefixFromOriginalPath,
  };

  app.use('/api/ai/patrons', patronAiLimiter, createProxyMiddleware(aiProxyOpts));
  app.use('/api/ai/staff', staffAiLimiter, createProxyMiddleware(aiProxyOpts));
  app.use('/api/ai/admin', adminAiLimiter, createProxyMiddleware(aiProxyOpts));

  app.use('/api/ai', createProxyMiddleware({
    ...aiProxyOpts,
    on: {
      proxyReq: (proxyReq) => {
        proxyReq.setHeader('X-Legacy-Routed', 'true');
      },
    },
  }));

  // ---- PATRONS (specific user-service routes before face-recognition-api catch-all) ----
  app.use('/api/patrons/search', createProxyMiddleware({
    target: config.services.faceRecognitionApi,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/patrons/stats', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/patrons/template', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/patrons/import/preview', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/patrons/import', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/patrons', createProxyMiddleware({
    target: config.services.faceRecognitionApi,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  // ---- NOTIFICATION-SERVICE (HTTP + WebSocket) ----
  const notificationProxy = createProxyMiddleware({
    target: config.services.notificationService,
    changeOrigin: true,
    ws: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  });
  app.use('/api/notifications', notificationProxy);

  // ---- AUTOMATION-SERVICE ----
  app.use('/api/automation', createProxyMiddleware({
    target: config.services.automationService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  // ---- USERS (user-service) ----
  app.use('/api/users/me', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/users/:id', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  app.use('/api/users', createProxyMiddleware({
    target: config.services.userService,
    changeOrigin: true,
    pathRewrite: stripApiPrefixFromOriginalPath,
  }));

  return { accessProxy, notificationProxy };
}
