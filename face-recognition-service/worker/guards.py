from __future__ import annotations

import logging
import os
import threading
import time
from collections import Counter

from infra.config import settings

logger = logging.getLogger(__name__)


class CameraCircuitBreaker:
    def __init__(self, camera_id: str, threshold: int = 3, cooldown: float = 30.0):
        """Khởi tạo bộ ngắt mạch (circuit breaker) theo từng camera để tránh nghẽn mạng."""
        self.camera_id = camera_id
        self.threshold = threshold
        self.cooldown = cooldown
        self.failures = 0
        self.last_failure_time: float = 0
        self._lock = threading.Lock()

    def can_execute(self) -> bool:
        """Kiểm tra cho phép gọi dịch vụ hay đang mở mạch chờ hết cooldown."""
        with self._lock:
            if self.failures < self.threshold:
                return True
            if time.time() - self.last_failure_time > self.cooldown:
                self.failures = 0
                return True
            return False

    def record_failure(self) -> None:
        """Ghi nhận một lần gọi lỗi và cập nhật thời điểm mở mạch."""
        with self._lock:
            self.failures += 1
            self.last_failure_time = time.time()
            logger.warning(
                "Circuit breaker for %s opened (failures=%d)",
                self.camera_id,
                self.failures,
            )

    def record_success(self) -> None:
        """Đặt lại bộ đếm lỗi về 0 sau khi gọi dịch vụ thành công."""
        with self._lock:
            self.failures = 0


_circuit_breakers: dict[str, CameraCircuitBreaker] = {}


def _breaker_for(camera_id: str) -> CameraCircuitBreaker:
    """Lấy hoặc tạo instance CameraCircuitBreaker tương ứng với camera_id."""
    if camera_id not in _circuit_breakers:
        _circuit_breakers[camera_id] = CameraCircuitBreaker(camera_id)
    return _circuit_breakers[camera_id]


def _get_face_match_threshold() -> float:
    """Đọc ngưỡng cosine similarity khớp khuôn mặt từ biến môi trường hoặc cấu hình."""
    try:
        raw = os.environ.get("FACE_MATCH_THRESHOLD")
        return float(raw) if raw not in (None, "") else getattr(settings, "face_match_threshold", 0.65)
    except (TypeError, ValueError):
        return 0.65


def _resolve_best_match(results: list[dict], threshold: float | None = None) -> dict | None:
    """Bầu chọn ứng viên khớp tốt nhất từ kết quả tìm kiếm Milvus theo số phiếu và điểm."""
    if not results:
        logger.debug("Milvus returned 0 results")
        return None
    effective_threshold = _get_face_match_threshold() if (threshold is None or threshold > 0.55) else threshold
    counts: Counter[str] = Counter()
    scores: dict[str, float] = {}
    for r in results:
        pid = r["user_id"]
        counts[pid] += 1
        scores[pid] = max(scores.get(pid, 0.0), r["score"])
    best_pid = max(scores, key=lambda pid: (counts[pid], scores[pid]))
    logger.info(
        "Face match: best_user=%s score=%.4f votes=%d threshold=%.4f (all_scores=%s)",
        best_pid[:8],
        scores[best_pid],
        counts[best_pid],
        effective_threshold,
        {k[:8]: round(v, 4) for k, v in scores.items()},
    )
    if scores[best_pid] >= effective_threshold:
        return {"user_id": best_pid, "score": scores[best_pid], "votes": counts[best_pid]}
    logger.warning(
        "Face match REJECTED: best_score=%.4f < threshold=%.4f",
        scores[best_pid],
        effective_threshold,
    )
    return None


def _check_redis_cooldown(patron_id: str, access_type: str) -> bool:
    """Check Redis cooldown — returns True if still in cooldown (skip).

    Fail-closed: Redis errors are logged and treated as cooldown (skip).
    """
    try:
        from infra.redis_cache import redis_client

        key = f"cooldown:{access_type}:{patron_id}"
        if redis_client.get(key):
            return True
        redis_client.setex(key, settings.access_cooldown_seconds, "1")
        return False
    except Exception as exc:
        logger.error(
            "Cooldown check failed (failing closed) for %s/%s: %s",
            patron_id,
            access_type,
            exc,
        )
        return True


def _scale_bbox_landmarks(
    bbox: list | None,
    landmarks: list | None,
    scale_x: float,
    scale_y: float,
) -> tuple[list | None, list | None]:
    """Scale bbox and landmarks from resized frame to original frame coordinates."""
    if bbox is not None and (scale_x != 1.0 or scale_y != 1.0):
        bbox = [round(b * scale_x if i % 2 == 0 else b * scale_y) for i, b in enumerate(bbox)]
    if landmarks is not None and (scale_x != 1.0 or scale_y != 1.0):
        landmarks = [[round(x * scale_x), round(y * scale_y)] for x, y in landmarks]
    return bbox, landmarks
