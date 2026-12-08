import 'reflect-metadata';
import express from 'express';
import cors from 'cors';
import { config } from './config';
import { AppDataSource } from './data-source';
import aiRoutes from './routes/ai.routes';
import cardParserRouter from './routes/card-parser';
import bookParserRouter from './routes/book-parser';
import patronChatRouter from './routes/chat.patron';
import staffChatRouter from './routes/chat.staff';
import adminChatRouter from './routes/chat.admin';
import companionRouter from './routes/companion';
import legacyChatRouter from './routes/chat.legacy';
import sessionRouter from './routes/session.routes';
import ragRouter from './routes/rag.routes';
import { errorHandler, setupProcessErrorHandlers } from '../../shared/error-handler';
import { createAuth, requireRole } from '../../shared/auth';
import { getCollection } from './clients/chromadb';
import { indexDocuments } from './rag/indexer';

const auth = createAuth({
  jwtSecret: config.jwtSecret,
  jwtAudience: config.jwtAudience,
  jwtIssuer: config.jwtIssuer,
});

export const app = express();

app.use(cors({ origin: config.corsOrigins.includes('*') ? true : config.corsOrigins, credentials: true }));
app.use(express.json({ limit: '1mb' }));

// Health check (no auth) - both /health and /ai/health
app.get('/health', async (_req, res) => {
  let chromaOk = false;
  let chromaCount = 0;
  try {
    const collection = await getCollection('patron');
    chromaCount = await collection.count();
    chromaOk = true;
  } catch {}
  res.json({
    status: 'ok',
    service: 'ai-service',
    mockMode: config.ai.mockMode,
    chromadb: { connected: chromaOk, documents: chromaCount },
  });
});

app.get('/ai/health', async (_req, res) => {
  let chromaOk = false;
  let chromaCount = 0;
  try {
    const collection = await getCollection('patron');
    chromaCount = await collection.count();
    chromaOk = true;
  } catch {}
  res.json({
    status: 'ok',
    service: 'ai-service',
    mockMode: config.ai.mockMode,
    chromadb: { connected: chromaOk, documents: chromaCount },
  });
});

// Companion streaming (SSE) — used by AIWidget store: POST /api/ai/companion/stream
app.use('/ai/companion', auth, companionRouter);

// Legacy unified chat endpoint: POST /api/ai/chat (backward compatibility)
// The gateway docs previously showed POST /api/ai/chat → keep alias to avoid 404
app.use('/ai/chat', auth, legacyChatRouter);

// Role-specific chat routes (NEW: role-isolated tool registries)
app.use('/ai/patrons/chat', auth, requireRole(['patron']), patronChatRouter);
app.use('/ai/staff/chat', auth, requireRole(['admin', 'staff']), staffChatRouter);
app.use('/ai/admin/chat', auth, requireRole(['admin']), adminChatRouter);

// Card text parsing (OCR result -> structured data via LLM)
// NOTE: Public endpoint — used during registration BEFORE login, so no auth required.
// Must be registered BEFORE the auth-protected /ai catch-all below.
app.use('/ai', cardParserRouter);
// NOTE: do NOT put requireRole(['admin','staff']) on this /ai mount. Express runs
// the middleware chain for every request matching the /ai prefix, so a 403 from
// requireRole would also block patron routes mounted below (/ai/recommendations/patron,
// /ai/sessions). The role guard now lives on book-parser's own route.
app.use('/ai', auth, bookParserRouter);

// AI routes - /ai/command-center/*, /ai/insights/* are guarded per-route with
// requireRole(['admin','staff']); /ai/recommendations/patron/:studentCode and
// /ai/tools are available to any authenticated user (incl. patrons).
app.use('/ai', auth, aiRoutes);

// Session retrieval - /ai/sessions/:sessionId (ownership enforced via getOwned)
app.use('/ai', auth, sessionRouter);

// RAG Document Management - /ai/rag/upload, /ai/rag/documents (admin/staff)
app.use('/ai/rag', auth, ragRouter);

app.use(errorHandler);

/** Khởi chạy trong index. */
async function start() {
  try {
    // Initialize PostgreSQL
    console.log('Connecting to PostgreSQL...');
    await AppDataSource.initialize();
    console.log('PostgreSQL connected');

    // Initialize ChromaDB
    console.log('Connecting to ChromaDB...');
    try {
      const collection = await getCollection('patron');
      const count = await collection.count();
      console.log(`ChromaDB connected. Collection "${config.chromaCollection}" has ${count} documents.`);
    } catch (error) {
      console.warn('ChromaDB connection warning:', error instanceof Error ? error.message : error);
      console.log('Continuing without ChromaDB connection...');
    }

    // Index knowledge base documents
    console.log('Indexing knowledge base documents...');
    try {
      await indexDocuments();
    } catch (error) {
      console.warn('Document indexing warning:', error instanceof Error ? error.message : error);
      console.log('Continuing without document indexing...');
    }

    setupProcessErrorHandlers();
    const server = app.listen(config.port, '0.0.0.0', () => {
      console.log(`AI service running on port ${config.port}`);
      console.log(`  Patron Chat:   /ai/patrons/chat (requireRole: patron)`);
      console.log(`  Staff Chat:    /ai/staff/chat (requireRole: admin, staff)`);
      console.log(`  Admin Chat:    /ai/admin/chat (requireRole: admin)`);
      console.log(`  Command Center: /ai/command-center/*`);
      console.log(`  LLM (primary):    ${config.llm.model} @ ${config.llm.baseUrl}`);
      if (config.openRouter.apiKey) console.log(`  LLM (fallback):   ${config.openRouter.model} @ OpenRouter`);
    });

    const shutdown = async () => {
      console.log('SIGTERM received, shutting down gracefully');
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
    console.error('Failed to start ai-service:', error);
    process.exit(1);
  }
}

// Only boot the server when this file is the entry point (node dist/.../index.js).
// Tests import `app` directly and must not start listeners or DB connections.
if (require.main === module) {
  start();
}
