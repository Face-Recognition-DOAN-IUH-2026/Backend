import 'reflect-metadata';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { config } from './config';
import { AppDataSource } from './data-source';
import { authRoutes, userRoutes, patronRoutes, internalRoutes, permissionRoutes } from './routes';
import { errorHandler, setupProcessErrorHandlers } from '../../shared/error-handler';

const app = express();

app.use(cors({ origin: config.corsOrigins, credentials: true }));
app.use(cookieParser());
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'user-service' });
});

app.use('/auth', authRoutes);
app.use('/users', userRoutes);
app.use('/patrons', patronRoutes);
app.use('/internal', internalRoutes);
app.use('/permissions', permissionRoutes);

app.use(errorHandler);

/** Khởi chạy trong index. */
async function start() {
  try {
    setupProcessErrorHandlers();
    await AppDataSource.initialize();
    console.log('Database initialized via TypeORM');

    const { startAmqpSubscriber } = require('./subscribers/AmqpSubscriber');
    startAmqpSubscriber().catch((e: any) => console.error('[AMQP] Subscriber error:', e.message));

    const { permissionService } = require('./services/PermissionService');
    permissionService.seedDefaultRoleConfigs().catch((e: any) =>
      console.warn('[PermissionService] Startup RBAC seed skipped:', e?.message || e)
    );

    const { userService, redis } = require('./services');
    const syncTimer = setTimeout(() => {
      userService.syncMissingFaceStatuses().catch((e: any) =>
        console.warn('[UserService] Startup face-status sync skipped:', e?.message || e)
      );
    }, 10_000);
    syncTimer.unref?.();

    const flushOutbox = () => {
      redis.flushFailedUserEvents().catch((e: any) =>
        console.warn('[RedisService] Outbox replay failed:', e?.message || e)
      );
    };
    const startupOutboxTimer = setTimeout(flushOutbox, 5_000);
    startupOutboxTimer.unref?.();
    const outboxTimer = setInterval(flushOutbox, 30_000);
    outboxTimer.unref?.();

    const server = app.listen(config.port, () => {
      console.log(`User service running on port ${config.port}`);
      console.log(`Environment: ${config.nodeEnv}`);
    });

    const shutdown = async () => {
      console.log('SIGTERM received, shutting down gracefully');
      clearTimeout(startupOutboxTimer);
      clearInterval(outboxTimer);
      server.close(async () => {
        await AppDataSource.destroy();
        console.log('Database connections closed');
        process.exit(0);
      });
      setTimeout(() => {
        console.error('Forced shutdown after timeout');
        process.exit(1);
      }, 10000);
    };

    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  } catch (error) {
    console.error('Failed to start:', error);
    process.exit(1);
  }
}

start();
