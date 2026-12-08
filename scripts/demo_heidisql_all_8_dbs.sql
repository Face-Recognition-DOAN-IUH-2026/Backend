-- ============================================================================
-- IUH SMART LIBRARY - DEMO SCHEMA & SAMPLE DATA FOR HEIDISQL (MariaDB)
-- 8 Microservice Databases: userdb, facedb, accessdb, borrowdb,
--                           scheduledb, aidb, notificationdb, automationdb
-- ============================================================================

-- 1. USERDB (user-service)
CREATE DATABASE IF NOT EXISTS userdb CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE userdb;

CREATE TABLE IF NOT EXISTS users (
  id CHAR(36) PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  full_name VARCHAR(255) NOT NULL,
  role VARCHAR(50) NOT NULL DEFAULT 'patron',
  student_code VARCHAR(30) UNIQUE,
  class_name VARCHAR(50),
  phone VARCHAR(20),
  card_number VARCHAR(50),
  status VARCHAR(30) NOT NULL DEFAULT 'active',
  membership_expiry DATE,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS role_permissions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  role_name VARCHAR(50) NOT NULL,
  resource VARCHAR(100) NOT NULL,
  action VARCHAR(50) NOT NULL,
  allowed TINYINT(1) NOT NULL DEFAULT 1,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_role_res_act (role_name, resource, action)
);

CREATE TABLE IF NOT EXISTS user_permission_overrides (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  resource VARCHAR(100) NOT NULL,
  action VARCHAR(50) NOT NULL,
  allowed TINYINT(1) NOT NULL,
  reason VARCHAR(255),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

INSERT IGNORE INTO users (id, email, password_hash, full_name, role, student_code, class_name, phone, card_number, status, membership_expiry) VALUES
('u-admin-01', 'maihuynhduongtuankiet7924@gmail.com', '$2b$10$demoHashAdmin01', 'Mai Huỳnh Dương Tuấn Kiệt', 'admin', '22664321', 'DHHTTT18ATT', '0901234567', 'THV-22664321', 'active', '2027-12-31'),
('u-staff-01', 'binh.nguyen@iuh.edu.vn', '$2b$10$demoHashStaff01', 'Nguyễn Thị Yến Bình', 'staff', '22694091', 'DHKTPM18B', '0902345678', 'THV-22694091', 'active', '2027-12-31'),
('u-patron-01', '22680091@student.iuh.edu.vn', '$2b$10$demoHashPatron01', 'Trần Đức Huy', 'patron', '22680091', 'DHKTPM18B', '0910003367', 'THV-22680091', 'active', '2027-12-05'),
('u-patron-02', '22680003@student.iuh.edu.vn', '$2b$10$demoHashPatron02', 'Lê Minh Anh', 'patron', '22680003', 'DHHTTT18A', '0910003368', 'THV-22680003', 'active', '2027-10-15'),
('u-patron-03', '22680065@student.iuh.edu.vn', '$2b$10$demoHashPatron03', 'Phạm Gia Bảo', 'patron', '22680065', 'DHKTPM18A', '0910003369', 'THV-22680065', 'active', '2027-09-20');

INSERT IGNORE INTO role_permissions (role_name, resource, action, allowed) VALUES
('admin', 'rbac', 'manage', 1),
('admin', 'ai_knowledge', 'upload', 1),
('staff', 'borrow_slips', 'create', 1),
('staff', 'kiosk_ekyc', 'enroll', 1),
('patron', 'books', 'read', 1),
('patron', 'ai_chatbot', 'ask_public', 1),
('patron', 'ai_knowledge', 'upload', 0);

INSERT IGNORE INTO user_permission_overrides (user_id, resource, action, allowed, reason) VALUES
('u-staff-01', 'reports', 'export', 1, 'Cho phép thủ thư trưởng xuất báo cáo kiểm kê');

-- 2. FACEDB (face-recognition-service)
CREATE DATABASE IF NOT EXISTS facedb CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE facedb;

CREATE TABLE IF NOT EXISTS patrons (
  id CHAR(36) PRIMARY KEY,
  student_code VARCHAR(30) NOT NULL UNIQUE,
  full_name VARCHAR(255) NOT NULL,
  class_name VARCHAR(50),
  card_number VARCHAR(50),
  status VARCHAR(30) DEFAULT 'active',
  current_status VARCHAR(20) DEFAULT 'outside',
  has_face TINYINT(1) DEFAULT 0,
  membership_expiry DATE,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS face_embeddings (
  id CHAR(36) PRIMARY KEY,
  patron_id CHAR(36) NOT NULL,
  angle ENUM('frontal','left','right','down') NOT NULL,
  milvus_vector_id BIGINT NOT NULL,
  minio_object_key VARCHAR(255) NOT NULL,
  quality_score DECIMAL(5,4) DEFAULT 0.9850,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (patron_id) REFERENCES patrons(id) ON DELETE CASCADE
);

INSERT IGNORE INTO patrons (id, student_code, full_name, class_name, card_number, status, current_status, has_face, membership_expiry) VALUES
('fa97b0f5-2be9-4789-8a0c-d137450f1843', '22680091', 'Trần Đức Huy', 'DHKTPM18B', 'THV-22680091', 'active', 'inside', 1, '2027-12-05'),
('p-0003', '22680003', 'Lê Minh Anh', 'DHHTTT18A', 'THV-22680003', 'active', 'inside', 1, '2027-10-15'),
('p-0065', '22680065', 'Phạm Gia Bảo', 'DHKTPM18A', 'THV-22680065', 'active', 'outside', 1, '2027-09-20');

INSERT IGNORE INTO face_embeddings (id, patron_id, angle, milvus_vector_id, minio_object_key, quality_score) VALUES
('fe-01', 'fa97b0f5-2be9-4789-8a0c-d137450f1843', 'frontal', 45120001, 'ekyc/22680091/frontal.jpg', 0.9971),
('fe-02', 'fa97b0f5-2be9-4789-8a0c-d137450f1843', 'left',    45120002, 'ekyc/22680091/left.jpg',    0.9810),
('fe-03', 'fa97b0f5-2be9-4789-8a0c-d137450f1843', 'right',   45120003, 'ekyc/22680091/right.jpg',   0.9845),
('fe-04', 'fa97b0f5-2be9-4789-8a0c-d137450f1843', 'down',    45120004, 'ekyc/22680091/down.jpg',    0.9760);

-- 3. ACCESSDB (access-service)
CREATE DATABASE IF NOT EXISTS accessdb CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE accessdb;

CREATE TABLE IF NOT EXISTS kiosk_devices (
  id CHAR(36) PRIMARY KEY,
  device_code VARCHAR(50) NOT NULL UNIQUE,
  location VARCHAR(150) NOT NULL,
  status VARCHAR(20) DEFAULT 'online',
  last_heartbeat DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS patron_access_states (
  patron_id CHAR(36) PRIMARY KEY,
  student_code VARCHAR(30) NOT NULL,
  current_state ENUM('inside','outside') NOT NULL DEFAULT 'outside',
  last_event_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS access_logs (
  id CHAR(36) PRIMARY KEY,
  patron_id CHAR(36) NOT NULL,
  student_code VARCHAR(30) NOT NULL,
  kiosk_id CHAR(36) NOT NULL,
  access_type ENUM('entry','exit') NOT NULL,
  similarity_score DECIMAL(5,4),
  latency_ms INT,
  status VARCHAR(30) NOT NULL DEFAULT 'granted',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (kiosk_id) REFERENCES kiosk_devices(id)
);

CREATE TABLE IF NOT EXISTS kiosk_approval_requests (
  id CHAR(36) PRIMARY KEY,
  patron_id CHAR(36) NOT NULL,
  kiosk_id CHAR(36) NOT NULL,
  reason VARCHAR(255),
  status ENUM('pending','approved','rejected') DEFAULT 'pending',
  reviewed_by VARCHAR(100),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

INSERT IGNORE INTO kiosk_devices VALUES
('kiosk-gate-01', 'GATE-MAIN-01', 'Cổng chính Tầng 1 - Thư viện IUH', 'online', NOW()),
('kiosk-gate-02', 'GATE-READ-02', 'Cổng Phòng đọc Tầng 3', 'online', NOW());

INSERT IGNORE INTO patron_access_states VALUES
('fa97b0f5-2be9-4789-8a0c-d137450f1843', '22680091', 'inside', NOW()),
('p-0003', '22680003', 'inside', NOW()),
('p-0065', '22680065', 'outside', NOW());

INSERT IGNORE INTO access_logs VALUES
('al-01', 'fa97b0f5-2be9-4789-8a0c-d137450f1843', '22680091', 'kiosk-gate-01', 'entry', 0.9963, 948, 'granted', NOW()),
('al-02', 'p-0003', '22680003', 'kiosk-gate-01', 'entry', 0.9882, 939, 'granted', NOW()),
('al-03', 'p-0065', '22680065', 'kiosk-gate-02', 'exit',  0.9710, 965, 'granted', NOW());

-- 4. BORROWDB (borrow-service)
CREATE DATABASE IF NOT EXISTS borrowdb CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE borrowdb;

CREATE TABLE IF NOT EXISTS books (
  id CHAR(36) PRIMARY KEY,
  isbn VARCHAR(20) NOT NULL UNIQUE,
  title VARCHAR(255) NOT NULL,
  author VARCHAR(150),
  category VARCHAR(100),
  shelf_location VARCHAR(100),
  total_copies INT DEFAULT 1,
  available_copies INT DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS book_copies (
  id CHAR(36) PRIMARY KEY,
  book_id CHAR(36) NOT NULL,
  barcode VARCHAR(50) NOT NULL UNIQUE,
  condition_status ENUM('normal','minor_damage','damaged','lost') DEFAULT 'normal',
  is_available TINYINT(1) DEFAULT 1,
  FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS borrow_slips (
  id CHAR(36) PRIMARY KEY,
  slip_code VARCHAR(30) NOT NULL UNIQUE,
  patron_id CHAR(36) NOT NULL,
  staff_id CHAR(36) NOT NULL,
  status ENUM('borrowing','returned','overdue') DEFAULT 'borrowing',
  borrowed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  due_date DATE NOT NULL
);

CREATE TABLE IF NOT EXISTS borrow_records (
  id CHAR(36) PRIMARY KEY,
  slip_id CHAR(36) NOT NULL,
  copy_id CHAR(36) NOT NULL,
  returned_at DATETIME NULL,
  fine_amount DECIMAL(12,0) DEFAULT 0,
  status ENUM('borrowed','returned','overdue') DEFAULT 'borrowed',
  FOREIGN KEY (slip_id) REFERENCES borrow_slips(id) ON DELETE CASCADE,
  FOREIGN KEY (copy_id) REFERENCES book_copies(id)
);

CREATE TABLE IF NOT EXISTS payment_orders (
  id CHAR(36) PRIMARY KEY,
  order_code VARCHAR(40) NOT NULL UNIQUE,
  patron_id CHAR(36) NOT NULL,
  amount DECIMAL(12,0) NOT NULL,
  payment_method VARCHAR(30) DEFAULT 'vietqr_sepay',
  status ENUM('pending','paid','cancelled') DEFAULT 'pending',
  paid_at DATETIME NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS vietqr_callbacks (
  id CHAR(36) PRIMARY KEY,
  order_code VARCHAR(40) NOT NULL,
  gateway_tx_id VARCHAR(80) NOT NULL,
  amount DECIMAL(12,0) NOT NULL,
  signature_valid TINYINT(1) DEFAULT 1,
  processed_ms INT DEFAULT 2300,
  received_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS system_configs (
  config_key VARCHAR(100) PRIMARY KEY,
  config_value VARCHAR(255) NOT NULL,
  description VARCHAR(255)
);

INSERT IGNORE INTO books VALUES
('bk-01', '978-1492056355', 'Fluent Python (2nd Edition)', 'Luciano Ramalho', 'Công nghệ thông tin', 'Kệ A2-04', 3, 2, NOW()),
('bk-02', '978-0134494166', 'Clean Architecture', 'Robert C. Martin', 'Kỹ thuật phần mềm', 'Kệ A1-12', 4, 3, NOW()),
('bk-03', '978-1449373320', 'Designing Data-Intensive Applications', 'Martin Kleppmann', 'Hệ thống phân tán', 'Kệ B1-08', 2, 2, NOW());

INSERT IGNORE INTO book_copies VALUES
('cp-01', 'bk-01', 'IUH-PY-0001', 'normal', 0),
('cp-02', 'bk-01', 'IUH-PY-0002', 'normal', 1),
('cp-03', 'bk-02', 'IUH-CA-0001', 'normal', 0),
('cp-04', 'bk-03', 'IUH-DDIA-001', 'normal', 1);

INSERT IGNORE INTO borrow_slips VALUES
('sl-01', 'PM-202612-001', 'fa97b0f5-2be9-4789-8a0c-d137450f1843', 'u-staff-01', 'borrowing', NOW(), '2026-12-21'),
('sl-02', 'PM-202612-002', 'p-0003', 'u-staff-01', 'returned', DATE_SUB(NOW(), INTERVAL 10 DAY), '2026-12-05');

INSERT IGNORE INTO borrow_records VALUES
('br-01', 'sl-01', 'cp-01', NULL, 0, 'borrowed'),
('br-02', 'sl-02', 'cp-03', DATE_SUB(NOW(), INTERVAL 1 DAY), 15000, 'returned');

INSERT IGNORE INTO payment_orders VALUES
('po-01', 'IUHLIB20261205001', 'p-0003', 15000, 'vietqr_sepay', 'paid', NOW(), DATE_SUB(NOW(), INTERVAL 1 DAY));

INSERT IGNORE INTO vietqr_callbacks VALUES
('vc-01', 'IUHLIB20261205001', 'SEPAY-TX-998812', 15000, 1, 2280, NOW());

INSERT IGNORE INTO system_configs VALUES
('max_borrow_books', '5', 'Số sách tối đa được mượn cùng lúc'),
('fine_per_day_vnd', '5000', 'Mức phạt trễ hạn mỗi ngày (VNĐ)');

-- 5. SCHEDULEDB (schedule-service)
CREATE DATABASE IF NOT EXISTS scheduledb CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE scheduledb;

CREATE TABLE IF NOT EXISTS library_zones (
  id CHAR(36) PRIMARY KEY,
  zone_name VARCHAR(100) NOT NULL,
  floor_number INT NOT NULL,
  latitude DECIMAL(10,7),
  longitude DECIMAL(10,7),
  radius_meters INT DEFAULT 120
);

CREATE TABLE IF NOT EXISTS staff_shifts (
  id CHAR(36) PRIMARY KEY,
  shift_name VARCHAR(50) NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL
);

CREATE TABLE IF NOT EXISTS staff_schedules (
  id CHAR(36) PRIMARY KEY,
  staff_id CHAR(36) NOT NULL,
  shift_id CHAR(36) NOT NULL,
  zone_id CHAR(36) NOT NULL,
  work_date DATE NOT NULL,
  status ENUM('scheduled','checked_in','completed','swapped') DEFAULT 'scheduled',
  FOREIGN KEY (shift_id) REFERENCES staff_shifts(id),
  FOREIGN KEY (zone_id) REFERENCES library_zones(id)
);

CREATE TABLE IF NOT EXISTS staff_attendance (
  id CHAR(36) PRIMARY KEY,
  schedule_id CHAR(36) NOT NULL,
  check_in_method ENUM('gps','wifi','manual') NOT NULL,
  distance_meters DECIMAL(6,2),
  checked_in_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (schedule_id) REFERENCES staff_schedules(id)
);

INSERT IGNORE INTO library_zones VALUES
('zn-01', 'Quầy Thủ thư Tầng 1', 1, 10.8221589, 106.6868454, 100),
('zn-02', 'Phòng Đọc Đa phương tiện Tầng 3', 3, 10.8222100, 106.6869000, 100);

INSERT IGNORE INTO staff_shifts VALUES
('sh-morning', 'Ca Sáng', '07:30:00', '11:30:00'),
('sh-afternoon', 'Ca Chiều', '13:00:00', '17:00:00');

INSERT IGNORE INTO staff_schedules VALUES
('sc-01', 'u-staff-01', 'sh-morning', 'zn-01', CURDATE(), 'checked_in');

INSERT IGNORE INTO staff_attendance VALUES
('att-01', 'sc-01', 'gps', 18.40, NOW());

-- 6. AIDB (ai-service)
CREATE DATABASE IF NOT EXISTS aidb CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE aidb;

CREATE TABLE IF NOT EXISTS ai_runs (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  role_scope ENUM('public','staff_only') NOT NULL,
  user_query TEXT NOT NULL,
  retrieved_chunks INT DEFAULT 4,
  latency_ms INT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ai_memories (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  summary TEXT NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ai_insights (
  id CHAR(36) PRIMARY KEY,
  topic VARCHAR(120) NOT NULL,
  metric_summary TEXT NOT NULL,
  generated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

INSERT IGNORE INTO ai_runs VALUES
('air-01', 'u-patron-01', 'public', 'Quy định mượn tối đa bao nhiêu cuốn sách và mức phạt trễ hạn?', 4, 820, NOW()),
('air-02', 'u-staff-01', 'staff_only', 'Quy trình xử lý khi độc giả làm hỏng sách hoặc mất thẻ?', 5, 910, NOW());

INSERT IGNORE INTO ai_insights VALUES
('aii-01', 'Nhu cầu mượn sách CNTT', 'Nhóm sách Python & Kiến trúc phần mềm chiếm 42% lượt mượn trong tháng.', NOW());

-- 7. NOTIFICATIONDB (notification-service)
CREATE DATABASE IF NOT EXISTS notificationdb CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE notificationdb;

CREATE TABLE IF NOT EXISTS notifications (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  channel ENUM('websocket','email','push') NOT NULL,
  title VARCHAR(200) NOT NULL,
  body TEXT NOT NULL,
  is_read TINYINT(1) DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS device_tokens (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  expo_push_token VARCHAR(255) NOT NULL,
  platform ENUM('android','ios') NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

INSERT IGNORE INTO notifications VALUES
('nt-01', 'u-patron-01', 'websocket', 'Xác thực cổng Face ID thành công', 'Chào mừng Trần Đức Huy vào Thư viện IUH lúc 08:15.', 1, NOW()),
('nt-02', 'u-patron-02', 'email', 'Gạch nợ VietQR thành công', 'Hệ thống đã xác nhận thanh toán 15.000đ cho mã đơn IUHLIB20261205001.', 0, NOW());

-- 8. AUTOMATIONDB (automation-service)
CREATE DATABASE IF NOT EXISTS automationdb CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE automationdb;

CREATE TABLE IF NOT EXISTS automation_tasks (
  id CHAR(36) PRIMARY KEY,
  handler_name VARCHAR(100) NOT NULL UNIQUE,
  cron_expression VARCHAR(50) NOT NULL,
  is_enabled TINYINT(1) DEFAULT 1,
  description VARCHAR(255)
);

CREATE TABLE IF NOT EXISTS automation_runs (
  id CHAR(36) PRIMARY KEY,
  task_id CHAR(36) NOT NULL,
  status ENUM('success','failed') NOT NULL,
  affected_rows INT DEFAULT 0,
  duration_ms INT DEFAULT 120,
  ran_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (task_id) REFERENCES automation_tasks(id)
);

INSERT IGNORE INTO automation_tasks VALUES
('at-01', 'check_overdue_borrows', '0 8 * * *', 1, 'Kiểm tra phiếu mượn quá hạn & tính phí phạt tự động'),
('at-02', 'send_due_date_reminders', '0 9 * * *', 1, 'Gửi nhắc nhở trước hạn trả sách 2 ngày'),
('at-03', 'cleanup_expired_qr_orders', '*/15 * * * *', 1, 'Dọn dẹp đơn VietQR hết hạn');

INSERT IGNORE INTO automation_runs VALUES
('ar-01', 'at-01', 'success', 3, 145, NOW()),
('ar-02', 'at-02', 'success', 12, 210, NOW());
