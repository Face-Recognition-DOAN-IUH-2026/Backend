from __future__ import annotations

import logging
import time
from typing import Any

from pymilvus import CollectionSchema, DataType, FieldSchema, MilvusClient as _MilvusClient
from pymilvus.exceptions import MilvusException
from pymilvus.milvus_client.index import IndexParams

logger = logging.getLogger(__name__)


class MilvusClient:
    def __init__(
        self,
        *,
        host: str,
        port: int,
        collection_name: str,
        dim: int,
        metric_type: str = "COSINE",
    ) -> None:
        """Kết nối Milvus, khởi tạo collection và đảm bảo index tìm kiếm vector."""
        self.host = host
        self.port = port
        self.collection_name = collection_name
        self.dim = dim
        self.metric_type = metric_type

        self.client = _MilvusClient(uri=f"http://{host}:{port}")
        self._get_or_create_collection()
        self._ensure_index()

    def _reload_collection(self) -> None:
        """Giải phóng và nạp lại collection vào bộ nhớ Milvus khi kênh gặp lỗi."""
        try:
            self.client.release_collection(self.collection_name)
        except Exception:
            pass
        try:
            self.client.load_collection(self.collection_name, timeout=30)
        except Exception as exc:
            logger.warning("Milvus load_collection timed out: %s", exc)

    def _with_retry(self, fn, max_retries=4, base_delay=1.0):
        """Thực thi thao tác Milvus kèm retry exponential backoff khi lag/mất kênh."""
        for attempt in range(max_retries):
            try:
                return fn()
            except MilvusException as e:
                err_str = str(e)
                if "Timestamp lag too large" in err_str and attempt < max_retries - 1:
                    delay = base_delay * (2 ** attempt)
                    logger.warning("Milvus timestamp lag, retrying in %.1fs (attempt %d/%d)", delay, attempt + 1, max_retries)
                    time.sleep(delay)
                    continue
                if "channel not available" in err_str and attempt < max_retries - 1:
                    logger.warning("Milvus channel not available, reloading collection (attempt %d/%d)", attempt + 1, max_retries)
                    self._reload_collection()
                    delay = base_delay * (2 ** attempt)
                    time.sleep(delay)
                    continue
                raise

    def _get_or_create_collection(self) -> None:
        """Tạo collection Milvus (id, user_id, angle, embedding) nếu chưa tồn tại."""
        if self.client.has_collection(self.collection_name):
            return
        schema = CollectionSchema(
            [
                FieldSchema(name="id", dtype=DataType.INT64, is_primary=True, auto_id=True),
                FieldSchema(name="user_id", dtype=DataType.VARCHAR, max_length=128),
                FieldSchema(name="angle", dtype=DataType.VARCHAR, max_length=50),
                FieldSchema(name="embedding", dtype=DataType.FLOAT_VECTOR, dim=self.dim),
            ]
        )
        self.client.create_collection(
            collection_name=self.collection_name,
            schema=schema,
            consistency_level="Bounded",
        )
        self._create_index()

    def _create_index(self) -> None:
        """Tạo index IVF_FLAT trên trường embedding và load collection."""
        index_params = IndexParams()
        index_params.add_index(
            field_name="embedding",
            metric_type=self.metric_type,
            index_type="IVF_FLAT",
            params={"nlist": 128},
        )
        self.client.create_index(
            collection_name=self.collection_name,
            index_params=index_params,
        )
        self.client.load_collection(self.collection_name)

    def _ensure_index(self) -> None:
        """Kiểm tra metric_type của index hiện tại; tạo lại nếu không khớp."""
        try:
            info = self.client.describe_index(self.collection_name, "embedding")
            mt = info.get("metric_type", "")
            if mt and mt.upper() != self.metric_type.upper():
                self.client.release_collection(self.collection_name)
                self.client.drop_index(self.collection_name, "embedding")
                logger.info("Dropped index with mismatched metric_type=%s, recreating with %s", mt, self.metric_type)
                self._create_index()
        except Exception:
            logger.warning("No existing index found, creating...")
            self._create_index()

    def insert_embedding(self, *, user_id: str, angle: str, embedding: list[float]) -> int:
        """Chèn vector khuôn mặt theo user_id và góc chụp, trả về primary key."""
        data = [{"user_id": user_id, "angle": angle, "embedding": embedding}]
        result = self.client.insert(self.collection_name, data)
        if not result:
            return 0
        if hasattr(result, "primary_keys"):
            return result.primary_keys[0] if result.primary_keys else 0
        if isinstance(result, dict):
            for key in ("primary_keys", "primary_key", "ids", "id"):
                v = result.get(key)
                if isinstance(v, (list, tuple)) and v:
                    return int(v[0])
                if isinstance(v, (int, str)):
                    return int(v)
        return 0

    def get_embeddings_by_user_id(self, user_id: str) -> list[dict[str, Any]]:
        """Truy vấn tất cả vector khuôn mặt của user_id (consistency mặc định)."""
        def _query():
            """Hàm bao truy vấn Milvus để truyền vào _with_retry."""
            return self.client.query(
                self.collection_name,
                filter=f'user_id == "{user_id}"',
                output_fields=["id", "angle", "embedding"],
            )
        results = self._with_retry(_query)
        return results or []

    def get_embedding_by_user_id(self, user_id: str) -> list[float] | None:
        """Lấy vector khuôn mặt đầu tiên của user_id (hoặc None nếu chưa có)."""
        rows = self.get_embeddings_by_user_id(user_id)
        if not rows:
            return None
        return rows[0].get("embedding")

    def get_embeddings_by_user_id_eventually(self, user_id: str) -> list[dict[str, Any]]:
        """Truy vấn vector của user_id với consistency Eventually để giảm độ trễ."""
        def _query():
            """Hàm bao truy vấn Eventually trên Milvus."""
            return self.client.query(
                self.collection_name,
                filter=f'user_id == "{user_id}"',
                output_fields=["id", "angle", "embedding"],
                consistency="Eventually",
            )
        results = self._with_retry(_query)
        return results or []

    def get_embedding_by_user_id_eventually(self, user_id: str) -> list[float] | None:
        """Lấy một vector của user_id ở chế độ đọc Eventually."""
        rows = self.get_embeddings_by_user_id_eventually(user_id)
        if not rows:
            return None
        return rows[0].get("embedding")

    def search(self, *, embedding: list[float], top_k: int = 5) -> list[dict[str, Any]]:
        """Tìm kiếm 1:N top_k khuôn mặt tương đồng nhất trên Milvus."""
        def _search():
            """Hàm bao thao tác tìm kiếm vector Milvus."""
            results = self.client.search(
                collection_name=self.collection_name,
                data=[embedding],
                anns_field="embedding",
                search_params={"metric_type": self.metric_type, "params": {"nprobe": 16}},
                limit=top_k,
                output_fields=["user_id", "angle"],
            )
            if not results:
                return []
            hits = []
            for r in results[0]:
                hits.append({
                    "user_id": r["entity"]["user_id"],
                    "angle": r["entity"].get("angle", ""),
                    "score": float(r["distance"]),
                })
            return hits
        return self._with_retry(_search)

    def searchEventually(self, *, embedding: list[float], top_k: int = 5) -> list[dict[str, Any]]:
        """Tìm kiếm 1:N tốc độ cao với mức nhất quán Eventually."""
        def _search():
            """Hàm bao thao tác tìm kiếm Eventually trên Milvus."""
            results = self.client.search(
                collection_name=self.collection_name,
                data=[embedding],
                anns_field="embedding",
                search_params={"metric_type": self.metric_type, "params": {"nprobe": 16}},
                limit=top_k,
                output_fields=["user_id", "angle"],
                consistency="Eventually",
            )
            if not results:
                return []
            hits = []
            for r in results[0]:
                hits.append({
                    "user_id": r["entity"]["user_id"],
                    "angle": r["entity"].get("angle", ""),
                    "score": float(r["distance"]),
                })
            return hits
        return self._with_retry(_search)

    def find_duplicate_user(
        self,
        *,
        embedding: list[float],
        exclude_user_id: str,
        threshold: float,
        top_k: int = 10,
    ) -> dict[str, Any] | None:
        """Tìm tài khoản khác có vector khuôn mặt trùng khớp (>= threshold), bỏ qua exclude_user_id."""
        from collections import Counter

        hits = self.search(embedding=embedding, top_k=top_k)
        other_hits = [h for h in hits if h.get("user_id") and h["user_id"] != exclude_user_id]
        if not other_hits:
            return None

        counts: Counter[str] = Counter()
        scores: dict[str, float] = {}
        for h in other_hits:
            uid = h["user_id"]
            counts[uid] += 1
            scores[uid] = max(scores.get(uid, 0.0), float(h["score"]))

        best_uid = max(scores, key=lambda uid: (counts[uid], scores[uid]))
        if scores[best_uid] >= threshold:
            return {"user_id": best_uid, "score": scores[best_uid], "votes": counts[best_uid]}
        return None

    def delete_by_user_id(self, *, user_id: str) -> None:
        """Xóa toàn bộ vector khuôn mặt thuộc user_id trên Milvus."""
        def _delete():
            """Hàm bao lệnh xóa theo user_id."""
            self.client.delete(self.collection_name, filter=f'user_id == "{user_id}"')
        self._with_retry(_delete)

    def delete_by_user_id_and_angle(self, *, user_id: str, angle: str) -> None:
        """Xóa vector khuôn mặt của user_id theo đúng một góc chụp cụ thể."""
        def _delete():
            """Hàm bao lệnh xóa theo user_id và angle."""
            self.client.delete(self.collection_name, filter=f'user_id == "{user_id}" and angle == "{angle}"')
        self._with_retry(_delete)


_milvus_singleton: MilvusClient | None = None


def get_milvus_client() -> MilvusClient:
    """Get or create the global MilvusClient singleton instance."""
    global _milvus_singleton
    if _milvus_singleton is None:
        from infra.config import settings
        _milvus_singleton = MilvusClient(
            host=settings.milvus_host,
            port=settings.milvus_port,
            collection_name=settings.milvus_collection,
            dim=512,
        )
    return _milvus_singleton

