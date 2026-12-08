import { AsyncLocalStorage } from 'async_hooks';
import { Request, Response, NextFunction } from 'express';

interface AuditContext {
  ipAddress: string | undefined;
  userAgent: string | undefined;
  requestPath: string | undefined;
}

const storage = new AsyncLocalStorage<AuditContext>();

/** Xử lý tác vụ audit context middleware (auditContext). */
export function auditContextMiddleware(req: Request, _res: Response, next: NextFunction) {
  const ctx: AuditContext = {
    ipAddress: req.ip || req.socket.remoteAddress,
    userAgent: req.get('user-agent'),
    requestPath: req.path,
  };
  storage.run(ctx, () => next());
}

/** Lấy thông tin audit context (auditContext). */
export function getAuditContext(): AuditContext | undefined {
  return storage.getStore();
}
