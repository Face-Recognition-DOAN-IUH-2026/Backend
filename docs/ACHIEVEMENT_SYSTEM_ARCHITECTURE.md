# Achievement System v2.0 — Architecture & Technical Specification

> **Mục tiêu:** Xây dựng hệ thống thành tựu 3D kết hợp động lực hành vi (Behavioral Motivation) và bảo toàn uy tín (Trust Preservation) theo vòng lặp: **Đọc sách → Hoàn thành → Duy trì → Khám phá → Bảo vệ thành tích**.
>
> **Nguyên tắc cốt lõi:** Achievement System **KHÔNG** phải là hệ thống tính điểm uy tín thứ hai. Hệ thống chỉ **đọc** dữ liệu từ `BorrowTrustService` (read-only), tuyệt đối không tự cộng/trừ Điểm Uy Tín.

---

## 1. Kiến trúc tổng thể (Event-Driven + Transactional Outbox)

Hệ thống được thiết kế thành một **module độc lập (`src/achievements/`)** bên trong `borrow-service` (tách biệt schema, engine, outbox và worker; dễ dàng tách thành service riêng trong tương lai mà không phải sửa logic nghiệp vụ).

```text
[Borrowing Flow: Return / Borrow / Renew / Trust Update]
       │ (trong cùng DB Transaction)
       ▼
[achievement_outbox]  ──►  [Outbox Worker / Consumer]
                                   │
                                   ▼
                        [Achievement Engine]
                         ├── EventValidator   (idempotency, anti-cheat)
                         ├── ProgressEngine   (streak, grace, unique_books)
                         ├── RuleEngine       (6 badges × 4 tiers, state machine)
                         └── NudgeEngine      (NudgeScore + Priority Override)
                                   │
                                   ▼
                        [Achievement DB (5+ tables)]
                                   │
                                   ▼
               [API /api/achievements/*] ──► [Frontend_Mobile]
```

---

## 2. Database Schema (PostgreSQL / TypeORM)

### 2.1. `achievement_definitions` — Định nghĩa huy chương & mùa thi
| Cột | Kiểu | Ràng buộc / Ghi chú |
| :--- | :--- | :--- |
| `code` | `varchar(64)` | `PRIMARY KEY` (vd: `ON_TIME_MASTER`) |
| `group_name` | `varchar(32)` | `HABIT`, `PROGRESSION`, `EXPLORATION`, `SEASONAL`, `TRUST`, `ENGAGEMENT` |
| `name` | `varchar(120)` | Tên hiển thị |
| `description` | `text` | Mô tả hành vi đạt huy chương |
| `tiers` | `jsonb` | `[{ "tier": "bronze", "target": 5 }, { "tier": "silver", "target": 10 }, { "tier": "gold", "target": 20 }, { "tier": "diamond", "target": 50 }]` |
| `is_seasonal` | `boolean` | `DEFAULT false` |
| `season_config` | `jsonb` | `nullable` — `{ "seasonId": "2026-HK1", "startDate": "2026-12-01", "endDate": "2026-12-31" }` (không hardcode tháng) |
| `definition_version` | `int` | `DEFAULT 1` |
| `is_active` | `boolean` | `DEFAULT true` |
| `created_at`, `updated_at` | `timestamptz` | Auto |

### 2.2. `user_achievements` — Trạng thái tiến độ hiện tại của độc giả
| Cột | Kiểu | Ràng buộc / Ghi chú |
| :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` |
| `user_id` | `uuid` | `NOT NULL`, `INDEX` |
| `achievement_code` | `varchar(64)` | `FK -> achievement_definitions(code)` |
| `current_tier` | `varchar(16)` | `nullable` (`bronze` \| `silver` \| `gold` \| `diamond`) |
| `current_value` | `int` | `DEFAULT 0` |
| `target_value` | `int` | Mục tiêu của cấp kế tiếp hoặc cấp hiện tại |
| `status` | `varchar(20)` | `LOCKED`, `IN_PROGRESS`, `UNLOCKED`, `ACTIVE`, `AT_RISK`, `PAUSED`, `RECOVERED`, `EXPIRED` |
| `streak_count` | `int` | `DEFAULT 0` |
| `best_streak` | `int` | `DEFAULT 0` (kỷ lục lịch sử, không bị xóa khi đứt chuỗi) |
| `grace_used_at` | `timestamptz` | `nullable` — thời điểm dùng Grace Period gần nhất |
| `last_qualified_at` | `timestamptz` | `nullable` — mốc hợp lệ gần nhất để tính chu kỳ duy trì |
| `unlocked_at` | `timestamptz` | `nullable` |
| `risk_since` | `timestamptz` | `nullable` |
| `recovered_at` | `timestamptz` | `nullable` |
| `is_showcased` | `boolean` | `DEFAULT false` (tối đa 3 huy chương trưng bày trên hồ sơ) |
| `showcase_order` | `smallint` | `nullable` (`1..3`) |
| `metadata` | `jsonb` | Lưu tập `unique_book_ids`, `unique_genres`, `season_id`, v.v. |
| `version` | `int` | `DEFAULT 1` (**Optimistic Locking** chống race condition) |
| `created_at`, `updated_at` | `timestamptz` | Auto |

- `UNIQUE (user_id, achievement_code)`

### 2.3. `achievement_events` — Lịch sử sự kiện & Chống trùng lặp (Idempotency)
| Cột | Kiểu | Ràng buộc / Ghi chú |
| :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` |
| `event_id` | `varchar(128)` | `UNIQUE NOT NULL` (vd: `BOOK_RETURNED:<borrowRecordId>` hoặc `<eventType>:<sourceId>:<achievementCode>`) |
| `user_id` | `uuid` | `NOT NULL`, `INDEX` |
| `achievement_code` | `varchar(64)` | `NOT NULL` |
| `source_type` | `varchar(32)` | `BORROW_RECORD`, `TRUST_CHECK`, `READING_SESSION`, `SEASON_CRON` |
| `source_id` | `varchar(64)` | ID giao dịch gốc để truy vết / audit |
| `event_type` | `varchar(40)` | `BOOK_RETURNED`, `BOOK_BORROWED`, `TRUST_UPDATED`, `READING_SESSION`, `STREAK_RECOVERED` |
| `delta_value` | `int` | Độ thay đổi tiến độ |
| `metadata` | `jsonb` | Chi tiết giao dịch tại thời điểm xử lý |
| `created_at` | `timestamptz` | Auto |

### 2.4. `achievement_unlocks` — Lịch sử mở khóa vĩnh viễn theo từng cấp
| Cột | Kiểu | Ràng buộc / Ghi chú |
| :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` |
| `user_id` | `uuid` | `NOT NULL`, `INDEX` |
| `achievement_code` | `varchar(64)` | `NOT NULL` |
| `tier` | `varchar(16)` | `bronze` \| `silver` \| `gold` \| `diamond` |
| `season_id` | `varchar(32)` | `DEFAULT 'GLOBAL'` (cho phép ghi nhận mỗi mùa với `EXAM_WARRIOR`) |
| `unlocked_at` | `timestamptz` | `NOT NULL` |
| `event_id` | `varchar(128)` | `NOT NULL` |
| `definition_version` | `int` | `NOT NULL` |

- `UNIQUE (user_id, achievement_code, tier, season_id)` — đảm bảo **chỉ mở khóa đúng 1 lần** cho mỗi cấp độ/mùa.

### 2.5. `achievement_notifications` — Quản lý popup thông báo mở khóa
| Cột | Kiểu | Ràng buộc / Ghi chú |
| :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` |
| `user_id` | `uuid` | `NOT NULL`, `INDEX` |
| `achievement_code` | `varchar(64)` | `NOT NULL` |
| `tier` | `varchar(16)` | `NOT NULL` |
| `type` | `varchar(32)` | `TIER_UNLOCKED`, `AT_RISK_WARNING`, `STREAK_RECOVERED` |
| `status` | `varchar(20)` | `PENDING` \| `DELIVERED` \| `ACKNOWLEDGED` |
| `acknowledged_at` | `timestamptz` | `nullable` |
| `created_at` | `timestamptz` | Auto |

### 2.6. `achievement_outbox` — Transactional Outbox
| Cột | Kiểu | Ràng buộc / Ghi chú |
| :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` |
| `event_id` | `varchar(128)` | `UNIQUE NOT NULL` |
| `event_type` | `varchar(40)` | `BOOK_RETURNED`, `TRUST_CHANGED`, `READING_SESSION_LOGGED` |
| `payload` | `jsonb` | `NOT NULL` |
| `status` | `varchar(20)` | `PENDING` \| `PROCESSING` \| `PROCESSED` \| `FAILED` |
| `retry_count` | `int` | `DEFAULT 0` |
| `next_retry_at` | `timestamptz` | Exponential backoff |
| `last_error` | `text` | `nullable` |
| `created_at`, `processed_at` | `timestamptz` | |

### 2.7. `user_reading_sessions` — Phiên đọc hợp lệ cho `NIGHT_READER`
| Cột | Kiểu | Ràng buộc / Ghi chú |
| :--- | :--- | :--- |
| `id` | `uuid` | `PRIMARY KEY` |
| `user_id` | `uuid` | `NOT NULL`, `INDEX` |
| `book_id` | `uuid` | `nullable` |
| `session_date` | `date` | Ngày đọc (múi giờ `Asia/Ho_Chi_Minh`) |
| `started_at` | `timestamptz` | Giờ bắt đầu (khung đêm `20:00–05:00`) |
| `duration_sec` | `int` | Tối thiểu `>= 300` giây (5 phút) để hợp lệ |
| `source` | `varchar(32)` | `APP_SUMMARY` \| `LIBRARY_STUDY` |
| `created_at` | `timestamptz` | Auto |

- `UNIQUE (user_id, session_date)` — mỗi ngày chỉ tính tối đa 1 phiên đọc hợp lệ (chống spam mở/đóng app).

---

## 3. State Machine & Nguyên tắc Bảo toàn Thành tích

### 3.1. 8 Trạng thái chuẩn
- `LOCKED`: Chưa đạt tiến độ nào (`current_value === 0`).
- `IN_PROGRESS`: Đang tích lũy hướng tới cấp kế tiếp.
- `UNLOCKED`: Đã đạt ít nhất cấp Đồng (`achievement_unlocks` đã ghi nhận).
- `ACTIVE`: Huy chương dạng duy trì (`ON_TIME_MASTER`, `TRUST_GUARDIAN`) đang hoạt động ổn định.
- `AT_RISK`: Sắp đứt chuỗi hoặc `BorrowTrustService` cảnh báo vi phạm / đang quá hạn.
- `PAUSED`: Tạm dừng chuỗi trong thời gian Grace Period (cho phép 1 lần ân hạn nếu trả trễ nhẹ <= 1 ngày trong vòng 30 ngày, không reset ngay lập tức về 0).
- `RECOVERED`: Đã hoàn tất trả sách / phục hồi chuỗi sau trạng thái `AT_RISK` hoặc `PAUSED`.
- `EXPIRED`: Chiến dịch theo mùa (`EXAM_WARRIOR`) đã kết thúc kỳ.

### 3.2. Tách bạch Thành tích lịch sử và Trạng thái duy trì
- `KNOWLEDGE_BOOKWORM` & `GENRE_EXPLORER`: Mở khóa là giữ vĩnh viễn (`UNLOCKED`), không bao giờ mất.
- `ON_TIME_MASTER`: Các cấp đã đạt trong `achievement_unlocks` và `best_streak` được **giữ vĩnh viễn**; khi trả quá hạn, chỉ `streak_count` hiện tại bị đặt về `0` (hoặc `PAUSED` nếu đủ điều kiện Grace Period) và trạng thái chuyển `AT_RISK` / `IN_PROGRESS`.
- `TRUST_GUARDIAN`: Huy chương đã mở khóa giữ nguyên trong bộ sưu tập; trạng thái duy trì chuyển `AT_RISK` khi `trust_level !== 'good'` và chuyển `RECOVERED` $\rightarrow$ `ACTIVE` khi điểm uy tín quay lại vùng Tốt.
- `EXAM_WARRIOR`: Kết quả mùa trước lưu vĩnh viễn theo `season_id` trong `achievement_unlocks`; sang mùa mới reset tiến độ mùa hiện tại.

---

## 4. Quy tắc nghiệp vụ 6 Huy chương & Chống gian lận

| Mã | Nhóm | Đồng | Bạc | Vàng | Kim Cương | Quy tắc & Anti-Cheat |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `ON_TIME_MASTER` | Habit / Streak | 5 | 10 | 20 | 50 | Đếm `streak_count` trả đúng hạn liên tiếp (không phạt, không hư hỏng). Phiếu hủy (`cancelled`) không tính. |
| `KNOWLEDGE_BOOKWORM` | Progression | 5 | 15 | 30 | 100 | Tính theo **`unique_books`** đã hoàn tất trả hợp lệ (`duration >= 1 giờ` sau khi mượn để chống mượn-trả ngay lập tức). Mượn lại cùng 1 `book_id` không tăng thêm. |
| `GENRE_EXPLORER` | Exploration | 2 | 3 | 5 | 10 | Tính theo số **thể loại duy nhất** (`unique_genres`) từ các lượt trả hợp lệ. |
| `EXAM_WARRIOR` | Seasonal | 3 | 5 | 8 | 12 | Lượt trả đúng hạn diễn ra trong khoảng `season_config.startDate..endDate` (cấu hình trong DB, không hardcode tháng). Mỗi mùa ghi nhận 1 bộ `achievement_unlocks` theo `season_id`. |
| `TRUST_GUARDIAN` | Trust / Maintenance | 5 | 15 | 30 | 60 | Đếm số lượt hoàn tất / chu kỳ duy trì khi `BorrowTrustService` ở vùng Tốt (`good`). Khi `trust_level !== 'good'` chuyển `AT_RISK`; **không** sửa điểm uy tín. |
| `NIGHT_READER` | Engagement | 3 | 7 | 14 | 30 | Số **ngày khác nhau** có phiên đọc hợp lệ (`20:00–05:00`, `duration_sec >= 300s`) kết hợp điều kiện không đang giữ sách quá hạn. |

---

## 5. Thuật toán `NudgeScore` & `Priority Override`

$$NudgeScore = 100 \times (0.35P + 0.30U + 0.20F + 0.15I) \times (1 - 0.6R)$$

- $P \in [0, 1]$: Tiến độ hoàn thành (`current_value / target_value`).
- $U \in [0, 1]$: Mức độ cấp bách (sắp đến hạn trả, sắp hết mùa thi, hoặc `AT_RISK`).
- $F \in [0, 1]$: Khả năng thực hiện được ngay (còn hạn mức mượn trống, có sách phù hợp sẵn trên kệ).
- $I \in [0, 1]$: Mức độ phù hợp hành vi gần đây của người dùng.
- $R \in [0, 1]$: Hệ số rủi ro hiện tại (từ `BorrowTrustService`).

### Quy tắc `Priority Override`
`NudgeScore` chỉ dùng để **xếp hạng gợi ý thành tựu**, tuyệt đối **không** ghi đè cảnh báo nghiệp vụ:
- Nếu `overdue_borrows > 0`:
  - `recommendedAction = { type: "RETURN_OVERDUE", priority: "HIGH", message: "Bạn đang có sách quá hạn. Hãy hoàn tất trả sách để bảo vệ uy tín." }`
  - Không hiển thị gợi ý mượn thêm sách để săn huy chương.
- Nếu `due_soon_borrows > 0`:
  - `recommendedAction = { type: "RETURN_DUE_SOON", priority: "MEDIUM" }`
- Ngược lại:
  - `recommendedAction = { type: "CONTINUE_FEATURED_ACHIEVEMENT", priority: "NORMAL" }`

---

## 6. API Contract (`/api/achievements/*`)

Tất cả endpoint yêu cầu `auth` JWT; **`userId` luôn lấy từ token**, tuyệt đối **không** nhận `current_value`, `status` hay yêu cầu mở khóa từ client.

| Method | Endpoint | Chức năng |
| :--- | :--- | :--- |
| `GET` | `/api/achievements/me` | Tổng quan (`summary`, `featuredAchievement`, `recommendedAction`, `newlyUnlocked`, `items`, `definitionVersion`, `timestamp`) |
| `GET` | `/api/achievements/me/detail/:code` | Chi tiết huy chương, các mốc cấp độ, trạng thái duy trì, URL/key model 3D & asset 2D |
| `GET` | `/api/achievements/me/history?cursor=&limit=20` | Lịch sử mở khóa & biến động sự kiện có phân trang cursor (`nextCursor`) |
| `POST` | `/api/achievements/acknowledge` | Body `{ notificationIds: string[] }` — xác nhận đã xem popup mở khóa (`ACKNOWLEDGED`), an toàn khi retry |
| `GET` | `/api/achievements/me/recommendations` | Danh sách gợi ý hành động xếp hạng theo `NudgeScore` + `Priority Override` |
| `PUT` | `/api/achievements/me/showcase` | Body `{ codes: string[] }` (tối đa 3 mã đã mở khóa) — Personal Achievement Showcase |

---

## 7. Asset Pipeline & 3D Strategy (`Frontend_Mobile`)

| Vị trí | Công nghệ | Định dạng | Chiến lược tải |
| :--- | :--- | :--- | :--- |
| Trang chủ / Widget | Image | `WebP` (từ chuẩn `1024×1024` nền trong suốt) | Bundle / Cached |
| Danh sách bộ sưu tập | `WebP` + `Reanimated` | Hiệu ứng nghiêng, scale nhẹ | Bundle / Cached |
| Modal mở khóa | `Lottie` + `Reanimated` | `animations/unlock.json` + `banners/` + `effects/` | Preload nhẹ |
| Màn hình Chi tiết | `GLB` + `Expo GL` / `R3F Native` | `badges/<code>/model.glb` | **Lazy-load** khi mở chi tiết; **fallback 2D WebP tương tác** nếu thiết bị yếu hoặc native GL chưa sẵn sàng; chỉ dùng Draco khi đã xác nhận decoder native ổn định |

Cấu trúc thư mục `Frontend_Mobile/assets/achievements/`:
`branding/`, `badges/<6_codes>/`, `tiers/`, `states/`, `effects/`, `frames/`, `banners/`, `animations/`.

---

## 8. Ma trận Kiểm thử Bắt buộc

| # | Test Case | Kết quả mong đợi |
| :---: | :--- | :--- |
| 1 | Trả sách đúng hạn | Tăng tiến độ `ON_TIME_MASTER`, `KNOWLEDGE_BOOKWORM` (nếu `book_id` mới), `GENRE_EXPLORER` (nếu thể loại mới) |
| 2 | Mượn cùng 1 cuốn sách 5 lần | `completed_loans` tăng nhưng `KNOWLEDGE_BOOKWORM` (`unique_books`) chỉ tính **1** |
| 3 | Trả sách quá hạn | Không tăng streak; chuyển trạng thái duy trì sang `AT_RISK` / mất streak hiện tại nhưng **giữ nguyên** huy chương đã mở khóa & `best_streak` |
| 4 | Phiếu mượn bị hủy (`cancelled`) | `EventValidator` bỏ qua, không cộng tiến độ |
| 5 | Event `BOOK_RETURNED` gửi 2 lần | `achievement_events.event_id` UNIQUE chặn trùng, chỉ xử lý đúng **1 lần** |
| 6 | Hai lượt trả đồng thời cùng lúc | Optimistic locking (`version`) + retry đảm bảo không mất tiến độ |
| 7 | Đang có sách quá hạn | `Priority Override` trả về `RETURN_OVERDUE` (`HIGH`), không gợi ý mượn thêm |
| 8 | Điểm uy tín trong `BorrowTrustService` đổi | `TRUST_GUARDIAN` đồng bộ sang `AT_RISK` hoặc `RECOVERED` mà không sửa điểm uy tín |
| 9 | Đạt mốc mở khóa huy chương | `achievement_unlocks` chỉ ghi nhận **1 lần**, tạo 1 `achievement_notifications` |
| 10 | Khôi phục chuỗi / Grace Period | Trạng thái chuyển `PAUSED`/`AT_RISK` $\rightarrow$ `RECOVERED` và ghi nhận `recovered_at` |
| 11 | Mất mạng khi gọi `/acknowledge` | Client retry an toàn (idempotent), không tạo lỗi hay hiện lại popup đã ack |
