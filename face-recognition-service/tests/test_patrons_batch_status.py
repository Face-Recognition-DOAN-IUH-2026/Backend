import sys
import uuid
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

# Mock insightface if not installed locally
insightface_mock = MagicMock()
sys.modules.setdefault("insightface", insightface_mock)
sys.modules.setdefault("insightface.app", insightface_mock.app)
sys.modules.setdefault("insightface.model_zoo", insightface_mock.model_zoo)

from api.routers.patrons import BatchEnrollmentStatusRequest, check_batch_enrollment_status


@pytest.mark.asyncio
async def test_batch_status_returns_true_from_postgres_when_milvus_fails():
    uid1 = str(uuid.uuid4())
    uid2 = str(uuid.uuid4())
    fake_db = MagicMock()

    with patch("api.routers.patrons.PatronRepository") as repo_cls, patch(
        "api.routers.patrons.get_milvus_client", side_effect=RuntimeError("milvus unavailable")
    ):
        repo_inst = repo_cls.return_value
        repo_inst.get_active_face_user_ids = AsyncMock(return_value={uid1})

        res = await check_batch_enrollment_status(
            BatchEnrollmentStatusRequest(user_ids=[uid1, uid2]),
            db=fake_db,
        )

    assert res == {"statuses": {uid1: True, uid2: False}}


@pytest.mark.asyncio
async def test_batch_status_merges_postgres_and_milvus():
    uid1 = str(uuid.uuid4())
    uid2 = str(uuid.uuid4())
    uid3 = str(uuid.uuid4())
    fake_db = MagicMock()

    mc_mock = MagicMock()
    mc_mock.collection_name = "face_embeddings"
    mc_mock.client.query.return_value = [{"user_id": uid2}]

    with patch("api.routers.patrons.PatronRepository") as repo_cls, patch(
        "api.routers.patrons.get_milvus_client", return_value=mc_mock
    ):
        repo_inst = repo_cls.return_value
        repo_inst.get_active_face_user_ids = AsyncMock(return_value={uid1})

        res = await check_batch_enrollment_status(
            BatchEnrollmentStatusRequest(user_ids=[uid1, uid2, uid3]),
            db=fake_db,
        )

    assert res == {"statuses": {uid1: True, uid2: True, uid3: False}}
