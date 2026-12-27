"""Realtime is the only canvas writer. Never trust client-supplied internal paths."""
import os
import re

import httpx
import sqlalchemy as sa
from fastapi import APIRouter, Depends, HTTPException

from accounts import eval_enabled
from db import engine, jobs
from security import EDIT, OWNER, UserID, authorize

router = APIRouter(prefix="/api/boards/{board_id}")


def make_client():
    return httpx.AsyncClient(
        base_url=os.getenv("REALTIME_URL", "http://localhost:4000").rstrip("/"),
        timeout=httpx.Timeout(20, connect=2), trust_env=False,
    )


client = make_client()


def segment(value: str):
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", value):
        raise HTTPException(422, "Invalid identifier")
    return value


async def realtime(board_id: str, path: str, body=None, method="GET"):
    """Fail over before delivery, or after ambiguous delivery only for replayable requests."""
    endpoint = f"/internal/boards/{segment(board_id)}/{path}"
    fallback = os.getenv("REALTIME_FALLBACK_URL", "").rstrip("/")
    urls = [endpoint]
    if fallback and fallback != str(client.base_url).rstrip("/"):
        urls.append(fallback + endpoint)
    # History actions carry a version to reject stale retries across cycles.
    replayable = method == "GET" or (method == "POST" and path in {"ai", "ai/undo", "ai/redo"})
    for index, url in enumerate(urls):
        has_fallback = index + 1 < len(urls)
        try:
            response = await client.request(
                method, url, json=body, headers={"X-Internal-Secret": os.environ["INTERNAL_SECRET"]},
            )
        except ValueError:
            raise HTTPException(422, "Invalid JSON value")
        except httpx.HTTPError as exc:
            if has_fallback and (replayable or isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout))):
                continue
            raise HTTPException(503, "Realtime service unavailable") from None
        if not (has_fallback and replayable and response.status_code in {502, 503, 504}):
            break
    try:
        data = response.json()
    except ValueError:
        raise HTTPException(503, "Realtime service unavailable")
    if not isinstance(data, dict) or response.is_redirect:
        raise HTTPException(503, "Unexpected realtime service response")
    if response.is_error:
        raise HTTPException(response.status_code, data.get("detail") or data.get("error") or "Operation failed")
    return data


@router.get("/objects", dependencies=[Depends(eval_enabled)])
async def objects(board_id: str, user_id: UserID):
    await authorize(board_id, user_id)
    result = await realtime(board_id, "objects")
    return {"objects": result["objects"]}


@router.post("/objects", dependencies=[Depends(eval_enabled)])
async def create(board_id: str, body: dict, user_id: UserID):
    await authorize(board_id, user_id, EDIT)
    return await realtime(board_id, "objects", body, "POST")


@router.patch("/objects/{object_id}", dependencies=[Depends(eval_enabled)])
async def patch(board_id: str, object_id: str, body: dict, user_id: UserID):
    await authorize(board_id, user_id, EDIT)
    return await realtime(board_id, f"objects/{segment(object_id)}", body, "PATCH")


@router.get("/state")
async def state(board_id: str, user_id: UserID, bootstrap: bool = False):
    await authorize(board_id, user_id)
    return await realtime(board_id, "bootstrap" if bootstrap else "state")


@router.get("/versions")
async def versions(board_id: str, user_id: UserID):
    await authorize(board_id, user_id)
    return await realtime(board_id, "versions")


@router.post("/versions")
async def checkpoint(board_id: str, body: dict, user_id: UserID):
    await authorize(board_id, user_id, EDIT)
    return await realtime(board_id, "versions", body, "POST")


@router.get("/versions/{version_id}")
async def preview(board_id: str, version_id: str, user_id: UserID):
    await authorize(board_id, user_id)
    return await realtime(board_id, f"versions/{segment(version_id)}")


@router.post("/versions/{version_id}/restore")
async def restore(board_id: str, version_id: str, user_id: UserID):
    await authorize(board_id, user_id, OWNER)
    return await realtime(board_id, f"versions/{segment(version_id)}/restore", {}, "POST")


@router.get("/ai")
async def operations(board_id: str, user_id: UserID):
    await authorize(board_id, user_id, EDIT)
    result = await realtime(board_id, "ai")
    if result["operations"]:
        async with engine.connect() as conn:
            rows = await conn.execute(sa.select(jobs.c.id, jobs.c.kind, jobs.c.created_at)
                                      .where(jobs.c.board_id == board_id))
            labels = {row.id: {"kind": row.kind, "created_at": row.created_at} for row in rows}
        for op in result["operations"]:
            op.update(labels.get(op["operation_id"], {}))
    return result


@router.post("/ai/undo")
async def undo(board_id: str, body: dict, user_id: UserID):
    await authorize(board_id, user_id, EDIT)
    return await realtime(board_id, "ai/undo", body, "POST")


@router.post("/ai/redo")
async def redo(board_id: str, body: dict, user_id: UserID):
    await authorize(board_id, user_id, EDIT)
    return await realtime(board_id, "ai/redo", body, "POST")
