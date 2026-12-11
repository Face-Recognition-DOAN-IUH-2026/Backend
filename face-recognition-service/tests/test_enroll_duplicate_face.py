from __future__ import annotations

from unittest.mock import MagicMock, patch
import numpy as np


def _dummy_vec(val: float = 0.25) -> list[float]:
    vec = np.full(512, val, dtype=np.float32)
    vec /= np.linalg.norm(vec)
    return vec.tolist()


def test_find_duplicate_user_ignores_self_and_matches_other():
    from infra.milvus_client import MilvusClient

    client = MilvusClient.__new__(MilvusClient)
    client.search = MagicMock(
        return_value=[
            {"user_id": "patron-self", "angle": "frontal", "score": 0.99},
            {"user_id": "patron-other", "angle": "frontal", "score": 0.82},
        ]
    )

    dup = client.find_duplicate_user(
        embedding=_dummy_vec(),
        exclude_user_id="patron-self",
        threshold=0.65,
    )
    assert dup is not None
    assert dup["user_id"] == "patron-other"
    assert dup["score"] == 0.82

    client.search.return_value = [
        {"user_id": "patron-self", "angle": "frontal", "score": 0.99},
        {"user_id": "patron-other", "angle": "frontal", "score": 0.50},
    ]
    assert (
        client.find_duplicate_user(
            embedding=_dummy_vec(),
            exclude_user_id="patron-self",
            threshold=0.65,
        )
        is None
    )


def test_enroll_task_blocks_duplicate_face():
    from worker import tasks

    milvus = MagicMock()
    milvus.find_duplicate_user.return_value = {"user_id": "other-user", "score": 0.88, "votes": 1}

    with (
        patch.object(tasks, "_get_patron_id_by_user_id", return_value="new-user"),
        patch.object(tasks, "_resolve_image", return_value=(b"raw", np.zeros((10, 10, 3), dtype=np.uint8))),
        patch.object(tasks, "check_face_quality", return_value={"valid": True, "score": 0.95}),
        patch.object(tasks, "run_liveness_analysis", return_value={"is_live": True, "liveness_score": 0.9}),
        patch.object(tasks, "extract_embedding_placeholder", return_value=_dummy_vec()),
        patch.object(tasks, "_get_milvus", return_value=milvus),
        patch.object(tasks, "_delete_temp_frame") as del_tmp,
    ):
        res = tasks.enroll_task.run("new-user", object_key="tmp/k.jpg", angle="frontal")

    assert res["status"] == "error"
    assert res["error"] == "DUPLICATE_FACE"
    assert res["matched_user_id"] == "other-user"
    milvus.insert_embedding.assert_not_called()
    del_tmp.assert_called_once_with("tmp/k.jpg")


def test_enroll_face_blocks_duplicate_face():
    from worker import tasks

    milvus = MagicMock()
    milvus.find_duplicate_user.return_value = {"user_id": "other-patron", "score": 0.91, "votes": 2}

    with (
        patch.object(tasks, "_get_temp_frame", return_value=b"raw"),
        patch.object(tasks, "safe_read_image_from_bytes", return_value=np.zeros((10, 10, 3), dtype=np.uint8)),
        patch.object(tasks, "resize_if_necessary", side_effect=lambda img, **_: img),
        patch.object(tasks, "detect_face_once", return_value={"valid": True, "embedding": _dummy_vec(), "score": 0.9}),
        patch.object(tasks, "_get_milvus", return_value=milvus),
        patch.object(tasks, "_delete_temp_frame") as del_tmp,
    ):
        res = tasks.enroll_face.run("new-patron", object_key="tmp/p.jpg", angle="frontal")

    assert res["status"] == "error"
    assert res["error"] == "DUPLICATE_FACE"
    assert res["matched_user_id"] == "other-patron"
    milvus.insert_embedding.assert_not_called()
    del_tmp.assert_called_once_with("tmp/p.jpg")


def test_batch_enroll_task_blocks_duplicate_face_and_skips_insert():
    from worker import tasks

    milvus = MagicMock()
    milvus.find_duplicate_user.return_value = {"user_id": "other-user", "score": 0.85, "votes": 1}

    with (
        patch.object(tasks, "_get_patron_id_by_user_id", return_value="new-user"),
        patch.object(tasks, "_resolve_image", return_value=(b"raw", np.zeros((10, 10, 3), dtype=np.uint8))),
        patch.object(tasks, "check_face_quality", return_value={"valid": True, "score": 0.95}),
        patch.object(tasks, "extract_embedding_placeholder", return_value=_dummy_vec()),
        patch.object(tasks, "_get_milvus", return_value=milvus),
        patch.object(tasks, "_delete_temp_frame"),
        patch.object(tasks, "_publish_face_result"),
        patch.object(tasks, "_sync_user_face_status"),
    ):
        res = tasks.batch_enroll_task.run("new-user", object_keys=["k1", "k2", "k3", "k4"])

    assert res["status"] == "error"
    milvus.insert_embedding.assert_not_called()
