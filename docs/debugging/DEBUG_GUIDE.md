# Backend Debug Guide & Service Routing Map

Tài liệu tra cứu nhanh: khi một API báo lỗi ở production/local, tra bảng dưới đây để nhảy thẳng tới **đúng service → đúng file → đúng lệnh xem log**.

---

## 1. Bản đồ định tuyến URL → Service

| Prefix URL | Service đích | Ghi chú quan trọng |
|---|---|---|
| `/api/auth/login`, `/api/auth/refresh`, `/api/auth/*` | `user-service:3001` | Đăng nhập, refresh token, đăng ký |
| `/api/auth/face-login` | `face-recognition-api:8000` | Đăng nhập bằng khuôn mặt |
| `/api/users/*`, `/api/permissions/*` | `user-service:3001` | Quản lý user, Dynamic RBAC (`rbac:role:*`, `rbac:user:*`) |
| `/api/patrons/login`, `/me`, `/:id/password`, `/:id/restore`, `/:id/card`, `/stats`, `/template`, `/import*` | `user-service:3001` | Xác thực độc giả, import Excel, khóa/gia hạn thẻ |
| `/api/patrons/search`, `/api/patrons` (GET/POST/PUT/DELETE), `/api/patrons/:id/enroll-batch` | **`face-recognition-api:8000`** | **Lưu ý:** CRUD + search + enroll khuôn mặt nằm ở Python FastAPI (kiểm tra RBAC từ Redis) |
| `/api/face/*`, `/api/kiosk/*`, `/api/camera/*`, `/api/tasks/*` | `face-recognition-api:8000` | Nhận diện, Kiosk SSE, camera, trạng thái Celery task |
| `/api/borrow/*`, `/api/library/*`, `/borrow/sepay`, `/borrow/payments` | `borrow-service:8000` | Mượn/trả, bản sao, Excel export, SePay VietQR webhook |
| `/api/access/*` *(kèm WS `/api/access/ws`)* | `access-service:3003` | Log ra/vào cổng, `inside/outside`, anomaly, realtime |
| `/api/schedules/*` | `schedule-service:3002` | Ca trực, khu vực, check-in GPS, chấm công thủ công |
| `/api/ai/patrons/*`, `/api/ai/staff/*`, `/api/ai/admin/*`, `/api/ai/*` | `ai-service:3004` | Chatbot Agent, RAG ChromaDB, AI Command Center |
| `/api/notifications/*` *(kèm WS `/notifications/ws`)* | `notification-service` | Push, Email, WebSocket thông báo |
| `/api/automation/*` | `automation-service` | Cron jobs, nhắc nợ, cảnh báo quá hạn |

---

## 2. Cấu trúc `api-gateway` sau refactor
```text
api-gateway/src/
├── index.ts                              # Bootstrap Express, CORS, X-Request-ID, Jira, WS upgrade
├── config.ts                             # Đọc env & URL các service
└── modules/
    ├── auth/jwtMiddleware.ts             # verifyToken, isTokenRevoked (Redis), sanitizeInput
    ├── rate-limit/limiters.ts            # globalLimiter, authLimiter, faceLimiter, AI limiters
    ├── proxy/registerProxyRoutes.ts      # Bảng định tuyến proxy HTTP/WS cho toàn bộ service
    └── health/health.routes.ts           # /healthz, /, /api/health, /api/healthz
```

---

## 3. Lệnh xem log nhanh trên EC2 theo từng lỗi

```bash
# 1. Trạng thái tất cả container
cd /opt/iuh-backend && docker compose -f docker-compose.yml -f docker-compose.prod.yml ps

# 2. Lỗi AI Chat / LLM / ChromaDB
docker logs --tail 100 ai-service 2>&1 | grep -A 10 -i "error\|failed\|\[LLM\]"

# 3. Lỗi Phân quyền động (403 fail-closed)
docker exec redis redis-cli KEYS "rbac:*"
docker logs --tail 100 borrow-service 2>&1 | grep -i "PermissionMiddleware"
docker logs --tail 100 face-recognition-api 2>&1 | grep -i "PermissionMiddleware"

# 4. Lỗi Mượn / Trả / SePay webhook
docker logs --tail 100 borrow-service 2>&1 | grep -i "error\|ReturnService\|PaymentService\|sepay"

# 5. Lỗi Nhận diện khuôn mặt / Cooldown
docker logs --tail 100 face-recognition-worker 2>&1 | grep -i "error\|cooldown\|enroll\|threshold"

# 6. Lỗi Chấm công / Lịch trực
docker logs --tail 100 schedule-service 2>&1 | grep -i "error\|manual\|checkIn"

# 7. Lỗi Thông báo RabbitMQ
docker logs --tail 100 notification-service 2>&1 | grep -i "AMQP\|error"
```

---

## 4. Quy ước prefix log phổ biến
| Prefix | File / Module nguồn |
|---|---|
| `[PermissionMiddleware]` | `shared/auth/permissions.ts` & `face-recognition-service/api/dependencies.py` |
| `[PermissionService]` | `user-service/src/services/PermissionService.ts` |
| `[LLM]` | `ai-service/src/clients/nvidia.ts` |
| `[Retriever]` | `ai-service/src/rag/retriever.ts` |
| `[AMQP]` | `shared/AmqpClient.ts` & `*/src/subscribers/AmqpSubscriber.ts` |
| `[ReturnService]` | `borrow-service/src/services/ReturnService.ts` |
| `[API-Gateway]` | `api-gateway/src/index.ts` |
