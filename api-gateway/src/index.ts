import express from 'express';
import http from 'http';
import crypto from 'crypto';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { config } from './config';
import { errorHandler, setupProcessErrorHandlers } from '../../shared/error-handler';
import {
  createJiraBug,
  getJiraIssue,
  searchJiraIssues,
  getIssueTransitions,
  transitionIssue,
  addComment,
} from '../../shared/jira-client';
import { globalLimiter, errorReportLimiter } from './modules/rate-limit/limiters';
import {
  sanitizeInput,
  isTokenRevoked,
  verifyToken,
  tokenBlacklistMiddleware,
} from './modules/auth/jwtMiddleware';
import { registerProxyRoutes, type RealtimeProxies } from './modules/proxy/registerProxyRoutes';
import { registerHealthRoutes } from './modules/health/health.routes';

const app = express();
app.set('trust proxy', 1);

// Correlation tracing: ensure every request carries an X-Request-ID
app.use((req, res, next) => {
  const reqId = (req.headers['x-request-id'] as string) || crypto.randomUUID();
  req.headers['x-request-id'] = reqId;
  res.setHeader('X-Request-ID', reqId);
  next();
});

const isAllowedOrigin = (origin: string | undefined): boolean => {
  if (!origin) return true;
  if (config.corsOrigins.includes('*')) return true;
  const configured = config.corsOrigins.map((o) => o.trim()).filter(Boolean);
  if (configured.includes(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.vercel\.app$/i.test(origin)) return true;
  if (/^https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.duckdns\.org(:\d+)?$/i.test(origin)) return true;
  if (/^https?:\/\/localhost(:\d+)?$/i.test(origin) || /^https?:\/\/127\.0\.0\.1(:\d+)?$/i.test(origin)) return true;
  return false;
};

app.use(helmet());
app.use(cookieParser());
app.use(cors({
  origin: (origin, callback) => {
    callback(null, isAllowedOrigin(origin));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin', 'X-Request-ID', 'X-Device-Id'],
  exposedHeaders: ['X-Request-ID'],
}));

app.use(globalLimiter);
app.use(tokenBlacklistMiddleware);

const realtimeProxies: RealtimeProxies = registerProxyRoutes(app);
registerHealthRoutes(app);

// ---- POST /errors/report — frontend/mobile error reporting endpoint ----
app.post('/errors/report', errorReportLimiter, verifyToken, express.json({ limit: '100kb' }), async (req, res) => {
  try {
    const { title, description, priority, labels, service, endpoint, method, stacktrace, requestBody } = req.body;
    if (!title) {
      res.status(400).json({ error: 'title is required' });
      return;
    }
    const issueUrl = await createJiraBug({
      title: sanitizeInput(title),
      description: sanitizeInput(description || title),
      priority: priority || 'Medium',
      labels: [...(labels || []), 'client-report'],
      service: service || 'frontend',
      endpoint,
      method,
      stacktrace,
      requestBody,
      userId: (req as any).user?.userId || (req as any).user?.sub,
      timestamp: new Date().toISOString(),
    });
    if (issueUrl) {
      res.json({ success: true, issueUrl });
    } else {
      res.json({ success: false, message: 'Jira disabled or rate limited' });
    }
  } catch (err: any) {
    console.error('[API-Gateway] Error report failed:', err.message);
    res.status(500).json({ error: 'Failed to report error' });
  }
});

// ---- JIRA READ/WRITE ROUTES ----
app.get('/api/jira/issue/:key', verifyToken, async (req, res) => {
  try {
    const issue = await getJiraIssue(req.params.key);
    if (issue) res.json(issue);
    else res.status(404).json({ error: 'Issue not found or Jira disabled' });
  } catch (err: any) {
    console.error('[API-Gateway] Jira issue fetch failed:', err.message);
    res.status(500).json({ error: 'Failed to fetch Jira issue' });
  }
});

app.get('/api/jira/search', verifyToken, async (req, res) => {
  try {
    const { jql, maxResults } = req.query;
    if (!jql) {
      res.status(400).json({ error: 'jql query parameter is required' });
      return;
    }
    const issues = await searchJiraIssues(jql as string, parseInt(maxResults as string) || 50);
    res.json({ issues, total: issues.length });
  } catch (err: any) {
    console.error('[API-Gateway] Jira search failed:', err.message);
    res.status(500).json({ error: 'Failed to search Jira issues' });
  }
});

app.get('/api/jira/issue/:key/transitions', verifyToken, async (req, res) => {
  try {
    const transitions = await getIssueTransitions(req.params.key);
    res.json({ transitions });
  } catch (err: any) {
    console.error('[API-Gateway] Jira transitions fetch failed:', err.message);
    res.status(500).json({ error: 'Failed to fetch transitions' });
  }
});

app.post('/api/jira/issue/:key/transition', verifyToken, express.json(), async (req, res) => {
  try {
    const { transitionId } = req.body;
    if (!transitionId) {
      res.status(400).json({ error: 'transitionId is required' });
      return;
    }
    const success = await transitionIssue(req.params.key, transitionId);
    if (success) res.json({ success: true });
    else res.status(500).json({ error: 'Failed to transition issue' });
  } catch (err: any) {
    console.error('[API-Gateway] Jira transition failed:', err.message);
    res.status(500).json({ error: 'Failed to transition issue' });
  }
});

app.post('/api/jira/issue/:key/comment', verifyToken, express.json(), async (req, res) => {
  try {
    const { body } = req.body;
    if (!body) {
      res.status(400).json({ error: 'body is required' });
      return;
    }
    const success = await addComment(req.params.key, body);
    if (success) res.json({ success: true });
    else res.status(500).json({ error: 'Failed to add comment' });
  } catch (err: any) {
    console.error('[API-Gateway] Jira comment failed:', err.message);
    res.status(500).json({ error: 'Failed to add comment' });
  }
});

function resolveFrontendTarget(originalUrl: string, frontendUrl: string): URL | null {
  if (!originalUrl || !originalUrl.startsWith('/') || originalUrl.startsWith('//')) return null;
  try {
    const base = new URL(frontendUrl);
    const target = new URL(originalUrl, base);
    return target.origin === base.origin ? target : null;
  } catch {
    return null;
  }
}

app.all('/*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found', message: `API route ${req.path} not configured in gateway` });
  }

  const targetUrl = resolveFrontendTarget(req.originalUrl, config.frontendUrl);
  if (!targetUrl) {
    return res.status(400).json({ error: 'Invalid target path' });
  }

  const options: http.RequestOptions = {
    hostname: targetUrl.hostname,
    port: parseInt(targetUrl.port) || 80,
    path: targetUrl.pathname + targetUrl.search,
    method: req.method,
    headers: {} as any,
  };

  const skipHeaders = ['host', 'connection'];
  for (const [key, value] of Object.entries(req.headers)) {
    if (!skipHeaders.includes(key.toLowerCase())) {
      (options.headers as any)[key] = value;
    }
  }

  const proxyReq = http.request({ ...options, timeout: 0 }, (proxyRes) => {
    res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
    proxyRes.pipe(res, { end: true });
  });

  proxyReq.on('error', (err) => {
    console.error(`[API-Gateway] Frontend proxy error: ${err.message}`);
    if (!res.headersSent) {
      res.status(502).json({ error: 'Bad gateway', message: err.message });
    }
  });

  req.pipe(proxyReq, { end: true });
});

app.use((_req, res) => {
  res.status(404).json({ error: 'Not Found' });
});

app.use(errorHandler);

const PORT = config.port;
setupProcessErrorHandlers();

function setupServerHandlers(server: ReturnType<typeof app.listen>) {
  server.setMaxListeners(50);
  server.on('upgrade', (req, socket, head) => {
    if (req.url?.startsWith('/api/access/ws')) {
      realtimeProxies.accessProxy.upgrade(req, socket as any, head);
      return;
    }
    if (req.url?.startsWith('/notifications/ws')) {
      realtimeProxies.notificationProxy.upgrade(req, socket as any, head);
      return;
    }
    socket.destroy();
  });
  server.keepAliveTimeout = 120000;
  const shutdown = async () => {
    console.log('SIGTERM received, shutting down gracefully');
    server.close(() => {
      console.log('HTTP server closed');
      process.exit(0);
    });
    setTimeout(() => {
      console.error('Forced shutdown after timeout');
      process.exit(1);
    }, 10000);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (config.nodeEnv !== 'test') {
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`API Gateway running on port ${PORT}`);
    if (config.nodeEnv !== 'production') {
      console.log('Routing: auth=user-service, borrow=borrow-service, access=access-service, face/camera=face-recognition-service');
    }
  });
  setupServerHandlers(server);
}

export { app, sanitizeInput, isTokenRevoked, verifyToken };
