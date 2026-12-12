import type { Express } from 'express';
import { config } from '../../config';

export function registerHealthRoutes(app: Express): void {
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', gateway: 'Node.js-API-Gateway', timestamp: new Date().toISOString() });
  });

  app.get('/', (_req, res) => {
    res.json({
      name: 'Face Recognition Platform API Gateway',
      version: '1.0.0',
      gateway: 'Node.js',
      services: {
        userService: config.services.userService,
        faceRecognitionApi: config.services.faceRecognitionApi,
        borrowService: config.services.borrowService,
        scheduleService: config.services.scheduleService,
        accessService: config.services.accessService,
        aiService: config.services.aiService,
      },
    });
  });

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'api-gateway', timestamp: new Date().toISOString() });
  });

  app.get('/api/healthz', (_req, res) => {
    res.json({ status: 'ok', gateway: 'Node.js-API-Gateway', timestamp: new Date().toISOString() });
  });
}
