import json
from unittest.mock import patch

import pytest
from fastapi import HTTPException

from api.dependencies import require_dynamic_permission

STAFF_ROLE_CONFIG = {
    "role": "staff",
    "crud": {
        "patrons": {"create": True, "read": True, "update": True, "delete": False, "approve": True, "print": True},
    },
}


@pytest.mark.asyncio
async def test_admin_bypasses_dynamic_permission():
    checker = require_dynamic_permission("patrons", "delete")
    admin = {"id": "admin-1", "role": "admin"}
    result = await checker(current_user=admin)
    assert result == admin


@pytest.mark.asyncio
async def test_staff_allowed_from_redis_role_config():
    checker = require_dynamic_permission("patrons", "update")
    staff = {"id": "staff-1", "role": "staff"}

    def fake_get(key: str):
        if key == "rbac:role:staff":
            return json.dumps(STAFF_ROLE_CONFIG).encode()
        return None

    with patch("api.dependencies.redis_client") as mock_redis:
        mock_redis.get.side_effect = fake_get
        result = await checker(current_user=staff)
    assert result == staff


@pytest.mark.asyncio
async def test_staff_denied_fail_closed_when_role_key_missing():
    checker = require_dynamic_permission("patrons", "update")
    staff = {"id": "staff-1", "role": "staff"}
    with patch("api.dependencies.redis_client") as mock_redis:
        mock_redis.get.return_value = None
        with pytest.raises(HTTPException) as exc:
            await checker(current_user=staff)
    assert exc.value.status_code == 403


@pytest.mark.asyncio
async def test_staff_denied_when_override_revokes_action():
    checker = require_dynamic_permission("patrons", "update")
    staff = {"id": "staff-1", "role": "staff"}
    override = {
        "enabled": True,
        "grantedCrud": {},
        "revokedCrud": {"patrons": {"update": True}},
    }

    def fake_get(key: str):
        if key == "rbac:role:staff":
            return json.dumps(STAFF_ROLE_CONFIG).encode()
        if key == "rbac:user:staff-1":
            return json.dumps(override).encode()
        return None

    with patch("api.dependencies.redis_client") as mock_redis:
        mock_redis.get.side_effect = fake_get
        with pytest.raises(HTTPException) as exc:
            await checker(current_user=staff)
    assert exc.value.status_code == 403


@pytest.mark.asyncio
async def test_fail_closed_403_when_redis_errors():
    checker = require_dynamic_permission("patrons", "read")
    staff = {"id": "staff-1", "role": "staff"}
    with patch("api.dependencies.redis_client") as mock_redis:
        mock_redis.get.side_effect = RuntimeError("redis down")
        with pytest.raises(HTTPException) as exc:
            await checker(current_user=staff)
    assert exc.value.status_code == 403
