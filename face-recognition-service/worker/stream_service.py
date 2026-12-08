from __future__ import annotations

import concurrent.futures
import logging
import threading
import time
from datetime import datetime
from typing import Callable, Dict, Optional

import cv2
import numpy as np

from infra.config import settings

logger = logging.getLogger(__name__)

MAX_RETRY_DELAY = 30
INITIAL_RETRY_DELAY = 1


class CameraStatus:
    def __init__(self, camera_id: str, url: str):
        """Khởi tạo đối tượng lưu trạng thái kết nối và thống kê khung hình của camera."""
        self.camera_id = camera_id
        self.url = url
        self.running = False
        self.connected = False
        self.frames_processed = 0
        self.last_frame_time: Optional[str] = None
        self.last_error: Optional[str] = None
        self.retry_count = 0
        self.next_retry_in: Optional[float] = None


class CameraStream:
    def __init__(self, camera_id: str, url: str, on_frame: Callable[[str, np.ndarray], None]):
        """Khởi tạo luồng đọc camera RTSP/HTTP kèm bộ đếm cooldown và executor."""
        self.camera_id = camera_id
        self.url = url
        self.on_frame = on_frame
        self._running = False
        self._thread: Optional[threading.Thread] = None
        self._last_process_time: float = 0
        self._cooldown: float = max(settings.frame_process_interval, 0.5)
        self._lock = threading.Lock()
        self._executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
        self._last_frame: Optional[np.ndarray] = None
        self._last_frame_lock = threading.Lock()
        self.status = CameraStatus(camera_id, url)

    def start(self):
        """Bắt đầu luồng nền đọc khung hình từ camera."""
        if self._running:
            return
        self._running = True
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        logger.info("Camera %s started", self.camera_id)

    def stop(self):
        """Dừng luồng đọc camera và đóng thread pool."""
        self._running = False
        self._executor.shutdown(wait=False)
        if self._thread:
            self._thread.join(timeout=5)
        with self._lock:
            self.status.running = False
            self.status.connected = False
        logger.info("Camera %s stopped", self.camera_id)

    def _run(self):
        """Vòng lặp đọc khung hình liên tục, tự động kết nối lại theo backoff khi lỗi."""
        retry_delay = INITIAL_RETRY_DELAY
        cap = None

        while self._running:
            if cap is None:
                cap = self._open_camera_or_wait()

            if cap is None:
                continue

            ret, frame = cap.read()
            if not ret:
                logger.warning("Camera %s lost frame, reconnecting...", self.camera_id)
                with self._lock:
                    self.status.connected = False
                    self.status.last_error = "Frame read failed"
                    self.status.retry_count += 1
                    self.status.next_retry_in = retry_delay
                cap.release()
                cap = None
                time.sleep(retry_delay)
                retry_delay = min(retry_delay * 2, MAX_RETRY_DELAY)
                continue

            retry_delay = INITIAL_RETRY_DELAY

            now = time.time()
            if now - self._last_process_time >= self._cooldown:
                self._last_process_time = now
                try:
                    # Offload callback to thread pool so frame read is not blocked
                    self._executor.submit(self._run_callback, self.camera_id, frame.copy())
                except Exception as e:
                    logger.error("Camera %s callback error: %s", self.camera_id, e)

        if cap:
            cap.release()
        with self._lock:
            self.status.running = False
            self.status.connected = False

    def _run_callback(self, camera_id: str, frame: np.ndarray):
        """Lưu ảnh chụp gần nhất và gọi callback xử lý frame trên thread riêng."""
        try:
            with self._last_frame_lock:
                self._last_frame = frame.copy()
            self.on_frame(camera_id, frame)
            with self._lock:
                self.status.connected = True
                self.status.frames_processed += 1
                self.status.last_frame_time = datetime.now().isoformat(timespec="seconds")
                self.status.last_error = None
                self.status.retry_count = 0
                self.status.next_retry_in = None
        except Exception as e:
            logger.error("Camera %s callback error: %s", camera_id, e)
            with self._lock:
                self.status.last_error = str(e)

    def _open_camera_or_wait(self) -> Optional[cv2.VideoCapture]:
        """Mở luồng VideoCapture với cấu hình buffer nhỏ; chờ backoff nếu thất bại."""
        cap = cv2.VideoCapture(self.url)
        if cap.isOpened():
            # Set properties ONCE on open (not on every frame — causes lag)
            cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
            cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
            cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
            cap.set(cv2.CAP_PROP_FPS, 15)
            with self._lock:
                self.status.running = True
                self.status.connected = True
                self.status.retry_count = 0
                self.status.next_retry_in = None
                self.status.last_error = None
            return cap
        cap.release()
        with self._lock:
            self.status.connected = False
            self.status.last_error = "Failed to open camera stream"
            self.status.retry_count = (self.status.retry_count or 0) + 1
            delay = min(
                INITIAL_RETRY_DELAY * (2 ** (self.status.retry_count - 1)),
                MAX_RETRY_DELAY,
            )
            self.status.next_retry_in = delay
        logger.warning(
            "Camera %s not reachable, retrying in %.1fs (attempt %d)",
            self.camera_id, delay, self.status.retry_count,
        )
        time.sleep(delay)
        return None

    def reconnect(self) -> bool:
        """Khởi động lại luồng camera thủ công khi người dùng yêu cầu."""
        logger.info("Camera %s manual reconnect triggered", self.camera_id)
        if not self._running:
            logger.warning("Camera %s reconnect called but stream not running", self.camera_id)
            return False

        # Signal _run loop to stop
        self._running = False

        # Wait for thread to finish (with timeout)
        if self._thread:
            self._thread.join(timeout=5)

        # Restart
        self._running = True
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        logger.info("Camera %s stream restarted", self.camera_id)
        return True

    def get_last_frame_jpeg(self) -> Optional[bytes]:
        """Mã hóa khung hình gần nhất sang JPEG (quality=80) để làm snapshot."""
        with self._last_frame_lock:
            if self._last_frame is None:
                return None
            frame = self._last_frame.copy()
        ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
        if not ok:
            return None
        return buf.tobytes()


class StreamService:
    def __init__(self):
        """Khởi tạo bộ quản lý tập trung nhiều luồng camera."""
        self._cameras: Dict[str, CameraStream] = {}
        self._callbacks: Dict[str, Callable] = {}

    def register_camera(self, camera_id: str, url: str):
        """Đăng ký một camera mới và gắn hàm chuyển tiếp frame tới callback."""
        def on_frame(cid: str, frame: np.ndarray):
            """Chuyển tiếp khung hình nhận được tới callback đã gán cho camera."""
            cb = self._callbacks.get(cid)
            if cb:
                cb(cid, frame)

        cam = CameraStream(camera_id, url, on_frame)
        self._cameras[camera_id] = cam

    def set_callback(self, camera_id: str, callback: Callable[[str, np.ndarray], None]):
        """Gán hàm xử lý khung hình cho camera_id tương ứng."""
        self._callbacks[camera_id] = callback

    def start_all(self):
        """Khởi chạy toàn bộ camera đã đăng ký."""
        for cam in self._cameras.values():
            cam.start()

    def stop_all(self):
        """Dừng toàn bộ luồng camera đang chạy."""
        for cam in self._cameras.values():
            cam.stop()

    def is_running(self, camera_id: str) -> bool:
        """Kiểm tra luồng camera có đang hoạt động hay không."""
        cam = self._cameras.get(camera_id)
        return cam is not None and cam._running

    def get_status(self, camera_id: str) -> Optional[dict]:
        """Lấy thông tin trạng thái chi tiết của một camera."""
        cam = self._cameras.get(camera_id)
        if not cam:
            return None
        with cam._lock:
            s = cam.status
            return {
                "camera_id": s.camera_id,
                "url": s.url,
                "running": s.running,
                "connected": s.connected,
                "frames_processed": s.frames_processed,
                "last_frame_time": s.last_frame_time,
                "last_error": s.last_error,
                "retry_count": s.retry_count,
                "next_retry_in": s.next_retry_in,
            }

    def get_all_status(self) -> list[dict]:
        """Lấy danh sách trạng thái của tất cả camera đã đăng ký."""
        return [self.get_status(cid) for cid in self._cameras if self.get_status(cid)]

    def reconnect(self, camera_id: str) -> bool:
        """Kích hoạt kết nối lại cho camera theo camera_id."""
        cam = self._cameras.get(camera_id)
        if not cam:
            return False
        return cam.reconnect()

    def get_last_frame_jpeg(self, camera_id: str) -> Optional[bytes]:
        """Trả về ảnh snapshot JPEG mới nhất của camera theo camera_id."""
        cam = self._cameras.get(camera_id)
        if not cam:
            return None
        return cam.get_last_frame_jpeg()


stream_service = StreamService()
