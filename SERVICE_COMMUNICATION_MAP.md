# Service Communication Map & RabbitMQ Audit

## 1. Bản đồ Giao tiếp 3 Lớp (HTTP + RabbitMQ + Realtime)

| Service | Giao tiếp HTTP nội bộ (Sync) | Phát Event / Task (Producer) | Nhận Event / Task (Consumer) | Realtime (WS / SSE) |
| :--- | :--- | :--- | :--- | :--- |
| **api-gateway** (`:80`) | Proxy `/api/*` tới 8 backend services | — | — | Proxy WS/SSE |
| **user-service** (`:3001`) | Phục vụ tra cứu patron/auth nội bộ | `user.events.fanout` (`USER_DELETED`), `user.registered` | `fine.paid`, `user.access.status_changed` | — |
| **borrow-service** (`:8000`) | Gọi `access-service` & `user-service` (`AccessServiceClient.ts`) | `fine.paid`, `payment.reconcile_needed`, `book.borrowed`, `book.returned`, `fine.incurred` | — | Nhận SePay Webhook `/sepay/webhook` |
| **access-service** (`:3003`) | Phục vụ trạng thái hiện diện `inside/outside` | `user.access.status_changed`, `access.realtime.fanout` | `user.events.fanout` (`user.events.fanout.access-service`) | `RealtimeHub` (WebSocket) |
| **schedule-service** (`:3002`) | Gọi `user-service` lấy danh sách nhân sự | `schedule.changed` | `user.events.fanout` (`user.events.fanout.schedule-service`) | — |
| **ai-service** (`:3004`) | Tools gọi `borrow-service`, `user-service`, `schedule-service` | — | — | Stream/HTTP response |
| **notification-service** (`:3006`) | — | `notifications.realtime.fanout` | `user.events.fanout` (`user.events.fanout.notification-service`), `notification.send`, `fine.paid` | WebSocket (`NotificationHub`), SMTP, Push |
| **automation-service** (`:3007`) | Gọi các service nghiệp vụ trong cron jobs | `notification.send` | `USER_DELETED`, `book.borrowed`, `book.returned`, `schedule.changed`, `fine.incurred` | — |
| **face-recognition-service** (`:8000`) | Gọi `user-service` (check thẻ), `access-service` (log vào/ra) | Celery tasks qua RabbitMQ | Celery Worker (`worker/tasks.py`) | SSE (`sse_manager.py`) |

---

## 2. Kết quả Audit 8 Hạng mục RabbitMQ (Sau khi khắc phục `AmqpClient.ts` & `UserEventSubscriber.ts`)

1. **Topology**:
   - Đã chuyển `subscribeFanoutReliable()` sang **named durable queue** riêng theo từng service (`user.events.fanout.access-service`, `user.events.fanout.notification-service`, `user.events.fanout.schedule-service`), kèm `<queue>.retry` và `<queue>.dlq`.
2. **Contract**:
   - Topic events sử dụng `EventEnvelope` thống nhất; sự kiện `USER_DELETED` kèm chữ ký HMAC (`verifySignature`).
3. **Reliability**:
   - Exchange `fanout` đặt `durable: true`; queue đặt `durable: true, exclusive: false, autoDelete: false`; message publish đặt `persistent: true`; consumer dùng `noAck: false` (manual ACK).
4. **Retry / DLQ**:
   - Đã sửa cả `subscribeFanoutReliable()` và `consume()`: khi lỗi xử lý, message được đẩy vào `<queue>.retry` (`messageTtl: 5000`, `deadLetterExchange: ''`, `deadLetterRoutingKey: <targetQueue>`) tối đa 3 lần (đếm qua `x-retry-count`). Sau 3 lần vẫn lỗi → chuyển sang `<queue>.dlq` kèm header `x-dlq-reason`.
   - Lỗi `SyntaxError` (JSON hỏng) được `nack(msg, false, false)` ngay, không retry vô ích.
5. **Error Propagation (Đã sửa nuốt lỗi)**:
   - Đã bổ sung `throw e;` trong `catch` của `UserEventSubscriber.ts` ở `access-service`, `notification-service` và `schedule-service` để lỗi DB không bị nuốt và message được đưa vào luồng retry/DLQ.
6. **Idempotency**:
   - `PaymentService` chống xử lý trùng webhook qua trạng thái `paid` / `reconcile_needed` và `vietqr_callbacks`; các handler `DELETE` theo `user_id` trong `UserEventSubscriber` có tính lũy đẳng tự nhiên.
7. **Security**:
   - `USER_DELETED` xác thực chữ ký HMAC qua `verifySignature(msg)` trước khi thực thi xóa dữ liệu.
8. **Observability**:
   - Ghi log `[AMQP] Retry x/3`, `[AMQP] DLQ after 3 retries`, lưu `x-dlq-reason` trong header của DLQ để dễ tra cứu và replay.
