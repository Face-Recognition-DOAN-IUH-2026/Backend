from __future__ import annotations

import json
import logging
import secrets as _secrets

from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.ext.asyncio import AsyncSession

from core.security import decode_token
from infra.config import settings
from infra.database import async_session_factory
from infra.redis_cache import redis_client

logger = logging.getLogger(__name__)

security = HTTPBearer()


async def get_db_session() -> AsyncSession:
    """Cung cấp AsyncSession kết nối PostgreSQL cho mỗi request."""
    async with async_session_factory() as session:
        yield session


def _try_decode_token(token: str, secrets: list[tuple[str, str]]) -> dict | None:
    """Thử giải mã JWT lần lượt theo danh sách secret hợp lệ."""
    for secret, expected_type in secrets:
        try:
            return decode_token(
                token=token,
                secret=secret,
                issuer=settings.jwt_issuer,
                audience=settings.jwt_audience,
                expected_type=expected_type,
            )
        except Exception:
            continue
    return None


def _decode_optional(request: Request) -> dict | None:
    """Giải mã Bearer token tùy chọn từ header Authorization (trả None nếu thiếu/lỗi)."""
    auth_header = request.headers.get("authorization") or ""
    if not auth_header.lower().startswith("bearer "):
        return None
    token = auth_header.split(" ", 1)[1].strip()
    secrets_list: list[tuple[str, str]] = [
        (settings.jwt_access_secret, "access"),
    ]
    if settings.service_jwt_secret:
        secrets_list.insert(0, (settings.service_jwt_secret, "access"))
    return _try_decode_token(token, secrets_list)


async def require_internal_key_or_staff(request: Request) -> dict | None:
    """Device/service guard: X-Internal-Key OR admin/staff JWT. 401/403 otherwise."""
    expected = settings.internal_api_key
    provided = request.headers.get("x-internal-key", "")
    if expected and provided and _secrets.compare_digest(provided, expected):
        return None
    user = _decode_optional(request)
    if user is not None:
        roles = user.get("roles") or []
        if any(role in ("admin", "staff") for role in roles):
            return user
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Insufficient permissions",
        )
    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Not authenticated",
    )


async def get_current_user(
    credentials: HTTPAuthorizationCredentials = Depends(security),
) -> dict:
    """Xác thực Bearer JWT bắt buộc và trích xuất thông tin người dùng hiện tại."""
    token = credentials.credentials

    secrets = [
        (settings.jwt_access_secret, "access"),
    ]
    if settings.service_jwt_secret:
        secrets.insert(0, (settings.service_jwt_secret, "access"))

    payload = _try_decode_token(token, secrets)
    if payload is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired token",
        )

    return {
        "id": payload["sub"],
        "email": payload.get("email", ""),
        "full_name": payload.get("full_name"),
        "role": (payload.get("roles") or [""])[0],
        "student_code": payload.get("student_code"),
    }


def require_role(required_role: str):
    """Tạo dependency kiểm tra quyền truy cập theo đúng vai trò yêu cầu."""
    async def role_checker(current_user: dict = Depends(get_current_user)) -> dict:
        """Từ chối truy cập (403) nếu vai trò người dùng không khớp."""
        if current_user["role"] != required_role:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Insufficient permissions",
            )
        return current_user

    return role_checker


# Đồng bộ với DEFAULT_ROLE_CONFIGS trong Backend/shared/auth/permissions.ts
DEFAULT_ROLE_CRUD: dict[str, dict[str, dict[str, bool]]] = {
    "staff": {
        "books": {"create": True, "read": True, "update": True, "delete": False, "approve": False, "print": True},
        "patrons": {"create": True, "read": True, "update": True, "delete": False, "approve": True, "print": True},
        "borrows": {"create": True, "read": True, "update": True, "delete": False, "approve": True, "print": True},
        "schedules": {"create": False, "read": True, "update": False, "delete": False, "approve": False, "print": True},
        "ai_tools": {"create": True, "read": True, "update": True, "delete": False, "approve": False, "print": False},
        "settings": {"create": False, "read": False, "update": False, "delete": False, "approve": False, "print": False},
        "stats": {"create": False, "read": True, "update": False, "delete": False, "approve": False, "print": True},
    },
    "patron": {
        "books": {"create": False, "read": True, "update": False, "delete": False, "approve": False, "print": False},
        "patrons": {"create": False, "read": False, "update": False, "delete": False, "approve": False, "print": False},
        "borrows": {"create": True, "read": True, "update": False, "delete": False, "approve": False, "print": False},
        "schedules": {"create": False, "read": False, "update": False, "delete": False, "approve": False, "print": False},
        "ai_tools": {"create": True, "read": True, "update": False, "delete": False, "approve": False, "print": False},
        "settings": {"create": False, "read": False, "update": False, "delete": False, "approve": False, "print": False},
        "stats": {"create": False, "read": False, "update": False, "delete": False, "approve": False, "print": False},
    },
}


def _resolve_dynamic_crud_allowed(
    role: str,
    role_config: dict | None,
    user_override: dict | None,
    resource: str,
    action: str,
) -> bool:
    """Tính quyền hiệu lực (base + grantedCrud - revokedCrud, revoked ưu tiên hơn)."""
    base_crud = (
        (role_config or {}).get("crud")
        or DEFAULT_ROLE_CRUD.get(role)
        or DEFAULT_ROLE_CRUD["patron"]
    )
    allowed = bool((base_crud.get(resource) or {}).get(action, False))
    if user_override and user_override.get("enabled"):
        if ((user_override.get("grantedCrud") or {}).get(resource) or {}).get(action) is True:
            allowed = True
        if ((user_override.get("revokedCrud") or {}).get(resource) or {}).get(action) is True:
            allowed = False
    return allowed


def require_dynamic_permission(resource: str, action: str):
    """Kiểm tra quyền động từ Redis (đồng bộ với shared/auth/permissions.ts, fail-closed)."""

    async def permission_checker(current_user: dict = Depends(get_current_user)) -> dict:
        role = (current_user.get("role") or "patron").lower()
        if role == "admin":
            return current_user

        user_id = current_user.get("id") or ""
        try:
            raw_role = redis_client.get(f"rbac:role:{role}")
            raw_user = redis_client.get(f"rbac:user:{user_id}") if user_id else None
            role_config = json.loads(raw_role) if raw_role else None
            user_override = json.loads(raw_user) if raw_user else None
        except Exception as exc:
            logger.warning(
                "[PermissionMiddleware] Failed to resolve from Redis, denying (fail-closed): user=%s role=%s req=%s:%s err=%s",
                user_id,
                role,
                resource,
                action,
                exc,
            )
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Không thể xác minh quyền truy cập, vui lòng thử lại",
            )

        if not _resolve_dynamic_crud_allowed(role, role_config, user_override, resource, action):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Bạn không có quyền {action} trên tài nguyên {resource}",
            )
        return current_user

    return permission_checker
