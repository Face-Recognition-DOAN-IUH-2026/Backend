from __future__ import annotations

import logging
import os
import uuid as _uuid
from datetime import date
from typing import Optional

import cv2
import httpx
import numpy as np
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from sqlalchemy.ext.asyncio import AsyncSession

from api.dependencies import get_db_session, require_internal_key_or_staff
from core.schemas import KioskResult, PatronPublic
from core.service_token import get_auth_headers
from core.uploads import validate_image_upload
from infra.config import settings
from infra.http_client import get_http_client
from infra.milvus_client import MilvusClient as _MilvusClient
from infra.minio_client import MinioStorage as _MinioStorage
from infra.patron_repository import PatronRepository
from infra.redis_cache import redis_client as _redis_client
from worker.celery_app import celery_app as _celery_app
from worker.tasks import _upload_temp_frame

USER_SERVICE = settings.user_service_url


def _internal_headers() -> dict[str, str]:
    """Tạo header JWT nội bộ để gọi API sang user-service."""
    return get_auth_headers(
        service_name="face-recognition-service",
        scopes=["patrons:read"],
        secret=settings.service_jwt_secret,
    )

router = APIRouter(
    prefix="/kiosk",
    tags=["kiosk"],
    dependencies=[Depends(require_internal_key_or_staff)],
)
celery_app = _celery_app
logger = logging.getLogger(__name__)


def _get_milvus_client() -> _MilvusClient:
    """Khởi tạo client kết nối Milvus cho collection khuôn mặt 512 chiều."""
    return _MilvusClient(
        host=settings.milvus_host,
        port=settings.milvus_port,
        collection_name=settings.milvus_collection,
        dim=512,
    )


async def _store_temp_frame(raw: bytes) -> str:
    """Lưu tạm khung hình vào MinIO và cache vào Redis (TTL 120s)."""
    object_key = await run_in_threadpool(_upload_temp_frame, raw, str(_uuid.uuid4()))
    _redis_client.setex(f"temp_frame:{object_key}", 120, raw)
    return object_key


async def _proxy_lookup_user(student_code: Optional[str] = None, card_number: Optional[str] = None) -> dict | None:
    """Tra cứu độc giả từ user-service theo mã sinh viên hoặc mã thẻ."""
    params = {}
    if student_code:
        params["student_code"] = student_code
    if card_number:
        params["card_number"] = card_number
    client = get_http_client()
    resp = await client.get(f"{USER_SERVICE}/internal/patrons/lookup", params=params, headers=_internal_headers())
    if resp.status_code >= 400:
        raise HTTPException(status_code=resp.status_code, detail="Failed to lookup patron")
    data = resp.json()
    return data.get("patron") if data.get("exists") else None


async def _proxy_get_user(user_id: str) -> dict:
    """Lấy thông tin chi tiết một độc giả từ user-service theo user_id."""
    client = get_http_client()
    resp = await client.get(f"{USER_SERVICE}/internal/patrons/{user_id}", headers=_internal_headers())
    if resp.status_code >= 400:
        raise HTTPException(status_code=resp.status_code, detail="Patron not found")
    return resp.json()


async def _proxy_create_user(body: dict) -> dict:
    """Tạo hồ sơ độc giả mới bên user-service qua internal API."""
    client = get_http_client()
    resp = await client.post(f"{USER_SERVICE}/internal/patrons", json=body, headers=_internal_headers())
    if resp.status_code >= 400:
        detail = resp.json().get("error", "Failed to create patron")
        raise HTTPException(status_code=resp.status_code, detail=detail)
    return resp.json()


async def _proxy_delete_user(user_id: str) -> None:
    """Xóa độc giả bên user-service (dùng rollback khi enroll thất bại)."""
    client = get_http_client()
    await client.delete(f"{USER_SERVICE}/internal/patrons/{user_id}", headers=_internal_headers())


async def _patron_to_public(user: dict, repo: PatronRepository) -> PatronPublic:
    """Chuyển dữ liệu user-service sang schema PatronPublic kèm cờ has_face."""
    user_id = _uuid.UUID(str(user["id"]))
    face = await repo.get_active_face(user_id)
    return PatronPublic(
        id=str(user_id),
        full_name=user.get("fullName") or user.get("full_name") or "",
        student_code=user.get("studentCode") or user.get("student_code") or "",
        class_name=user.get("className") or user.get("class_name"),
        identity_number=user.get("identityNumber") or user.get("identity_number"),
        email=user.get("email"),
        phone=user.get("phone"),
        card_number=user.get("cardNumber") or user.get("card_number") or "",
        issue_date=user.get("issueDate") or user.get("issue_date"),
        membership_expiry=user.get("membershipExpiry") or user.get("membership_expiry") or date(2099, 12, 31),
        status=user.get("status") or "active",
        current_status=user.get("currentStatus") or user.get("current_status") or "outside",
        created_at=user.get("createdAt") or user.get("created_at"),
        updated_at=user.get("updatedAt") or user.get("updated_at"),
        has_face=face is not None,
    )


def _is_expired(user: dict) -> bool:
    """Kiểm tra thẻ độc giả đã quá hạn sử dụng hay chưa."""
    expiry_raw = user.get("membershipExpiry") or user.get("membership_expiry")
    return bool(expiry_raw and str(expiry_raw)[:10] < str(date.today()))


@router.post("/lookup")
async def kiosk_lookup(
    student_code: Optional[str] = None,
    card_number: Optional[str] = None,
    db: AsyncSession = Depends(get_db_session),
):
    """Tra cứu nhanh độc giả tại Kiosk kèm trạng thái khuôn mặt và hạn thẻ."""
    repo = PatronRepository(db)
    user = await _proxy_lookup_user(student_code=student_code, card_number=card_number)
    if not user:
        return {"exists": False, "patron": None, "has_face": False, "is_expired": False}
    user_id = _uuid.UUID(str(user["id"]))
    return {
        "exists": True,
        "patron": (await _patron_to_public(user, repo)).model_dump(),
        "has_face": await repo.get_active_face(user_id) is not None,
        "is_expired": _is_expired(user),
    }


@router.post("/enter")
async def kiosk_enter(
    image: UploadFile,
    student_code: str = Form(...),
    db: AsyncSession = Depends(get_db_session),
):
    """Kiểm tra hạn thẻ và gửi tác vụ xác thực khuôn mặt 1:1 tại cổng Kiosk."""
    repo = PatronRepository(db)
    user = await _proxy_lookup_user(student_code=student_code)
    if not user:
        raise HTTPException(404, "Patron not found")
    if _is_expired(user):
        return KioskResult(success=False, message="Membership has expired")

    user_id = _uuid.UUID(str(user["id"]))
    face = await repo.get_active_face(user_id)
    if not face:
        return KioskResult(success=False, message="Patron has no enrolled face")

    raw = await image.read()
    validate_image_upload(raw)
    object_key = await _store_temp_frame(raw)
    task = celery_app.send_task(
        "verify_face",
        kwargs={"patron_id": str(user_id), "object_key": object_key},
    )
    return KioskResult(
        success=True,
        message="Face verification in progress",
        patron=await _patron_to_public(user, repo),
        job_id=task.id,
    )
