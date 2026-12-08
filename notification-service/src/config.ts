import dotenv from 'dotenv';
dotenv.config();

/** Kiểm tra biến môi trường bắt buộc đã được thiết lập và trả về giá trị, ném lỗi khởi động nếu thiếu. */
function requireEnv(value: string | undefined, name: string): string {
  if (!value) throw new Error(`[Config] ${name} must be set`);
  return value;
}

// Validate required secrets at startup
const jwtSecret = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET;

if (!jwtSecret) {
  throw new Error('[Config] JWT_SECRET or JWT_ACCESS_SECRET must be set');
}

export const config = {
  port: parseInt(process.env.PORT || '3006', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  jwtSecret,
  jwtIssuer: process.env.JWT_ISSUER || 'face-recognition',
  jwtAudience: process.env.JWT_AUDIENCE || 'face-recognition-users',
  serviceJwtSecret: requireEnv(process.env.SERVICE_JWT_SECRET, 'SERVICE_JWT_SECRET'),
  redisUrl: process.env.REDIS_URL || 'redis://redis:6379/0',
  db: {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: process.env.DB_NAME || 'notificationdb',
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
  },
  corsOrigins: process.env.CORS_ORIGINS?.split(',') || [],
  smtp: {
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    secure: process.env.SMTP_SECURE === 'true',
    user: requireEnv(process.env.SMTP_USER, 'SMTP_USER'),
    pass: requireEnv(process.env.SMTP_PASS, 'SMTP_PASS'),
    from: process.env.SMTP_FROM || 'Thu Vien IUH <noreply@iuh.edu.vn>',
  },
};
