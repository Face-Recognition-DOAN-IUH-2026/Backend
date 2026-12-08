import { AsyncLocalStorage } from 'async_hooks';
import { Request, Response, NextFunction } from 'express';

interface AuditContext {
  ipAddress: string | undefined;
  userAgent: string | undefined;
  requestPath: string | undefined;
}

const storage = new AsyncLocalStorage<AuditContext>();

/** Middleware lưu thông tin IP, User-Agent và đường dẫn request vào AsyncLocalStorage để dùng cho ghi nhận audit log. */
export function auditContextMiddleware(req: Request, _res: Response, next: NextFunction) {
  const ctx: AuditContext = {
    ipAddress: req.ip || req.socket.remoteAddress,
    userAgent: req.get('user-agent'),
    requestPath: req.path,
  };
  storage.run(ctx, () => next());
}

/** Truy xuất thông tin ngữ cảnh audit của request hiện tại từ AsyncLocalStorage. */
export function getAuditContext(): AuditContext | undefined {
  return storage.getStore();
}
