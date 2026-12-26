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
        timeout=20, trust_env=False,
    )


client = make_client()


def segment(value: str):
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", value):
        raise HTTPException(422, "Invalid identifier")
    return value


async def realtime(board_id: str, path: str, body=None, method="GET"):
    try:
        response = await client.request(
            method, f"/internal/boards/{segment(board_id)}/{path}",
            json=body, headers={"X-Internal-Secret": os.environ["INTERNAL_SECRET"]},
        )
    except (ValueError, UnicodeError):
        raise HTTPException(422, "Invalid JSON value")
    except httpx.HTTPError:
        raise HTTPException(503, "Realtime service unavailable")
    try:
        data = response.json()
    except ValueError:
        raise HTTPException(503, "Realtime service unavailable")
    if response.is_error:
        raise HTTPException(response.status_code, data.get("detail") or data.get("error") or "Operation failed")
    return data


@router.get("/objects", dependencies=[Depends(eval_enabled)])
async def objects(board_id: str, user_id: UserID):
    await authorize(board_id, user_id)
    return await realtime(board_id, "objects")


@router.post("/objects", dependencies=[Depends(eval_enabled)])
async def create(board_id: str, body: dict, user_id: UserID):
    await authorize(board_id, user_id, EDIT)
    return await realtime(board_id, "objects", body, "POST")


@router.patch("/objects/{object_id}", dependencies=[Depends(eval_enabled)])
async def patch(board_id: str, object_id: str, body: dict, user_id: UserID):
    await authorize(board_id, user_id, EDIT)
    return await realtime(board_id, f"objects/{segment(object_id)}", body, "PATCH")


@router.get("/state")
async def state(board_id: str, user_id: UserID):
    await authorize(board_id, user_id)
    return await realtime(board_id, "state")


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
