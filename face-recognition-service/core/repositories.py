from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol


@dataclass(frozen=True)
class EmbeddingSearchResult:
    user_id: str
    score: float


class EmbeddingRepository(Protocol):
    async def upsert_embedding(self, user_id: str, embedding: list[float]) -> None:
        """Lưu mới hoặc cập nhật vector khuôn mặt theo user_id."""
        ...

    async def search_1n(
        self, embedding: list[float], top_k: int = 1, metric: str = "cosine"
    ) -> list[EmbeddingSearchResult]:
        """Tìm kiếm 1:N top_k khuôn mặt tương đồng nhất."""
        ...

    async def delete_user_embeddings(self, user_id: str) -> None:
        """Xóa toàn bộ vector khuôn mặt của một user_id."""
        ...


class UserRepository(Protocol):
    async def create_user(self, email: str, password_hash: str, role: str) -> str:
        """Tạo tài khoản người dùng mới và trả về ID."""
        ...

    async def get_user_by_email(self, email: str):
        """Tìm người dùng theo địa chỉ email."""
        ...

    async def get_user_by_id(self, user_id: str):
        """Tìm người dùng theo mã user_id."""
        ...

    async def delete_user(self, user_id: str) -> None:
        """Xóa người dùng theo mã user_id."""
        ...


class AuditLogRepository(Protocol):
    async def insert_event(self, *, user_id: str | None, event_type: str, metadata: dict) -> None:
        """Ghi nhận sự kiện nhật ký kiểm toán (audit log)."""
        ...

