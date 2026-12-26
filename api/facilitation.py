"""Persist requests before dispatch. Worker recovery republishes overdue requests."""
import os
import time
from typing import Literal

import httpx
import sqlalchemy as sa
from fastapi import APIRouter, HTTPException, UploadFile
from pydantic import BaseModel, Field
from redis.asyncio import Redis
from redis.exceptions import RedisError

from bridge import realtime
from db import engine, jobs
from security import EDIT, UserID, authorize

router = APIRouter(prefix="/api/boards/{board_id}")
queue = Redis.from_url(
    os.getenv("REDIS_URL", "redis://localhost:6379/0"),
    decode_responses=True, socket_connect_timeout=2, socket_timeout=5,
)
STREAM = "mirro:ai"
PASCAL_BASE = "https://api.pascalai.tech/v1"
GROUP = "workers"
job_fields = [jobs.c.id, jobs.c.kind, jobs.c.status, jobs.c.progress, jobs.c.error, jobs.c.result]


class Request(BaseModel):
    kind: Literal["cluster", "diagram", "summary", "critique"]
    prompt: str = Field(default="", max_length=4000)
    object_ids: list[str] = Field(default_factory=list, max_length=2000)
    x: float = Field(default=100, ge=-1e7, le=1e7)
    y: float = Field(default=100, ge=-1e7, le=1e7)


async def quota(user_id):
    try:
        minute = int(time.time()) // 60
        key = f"mirro:ai:requests:{minute}:{user_id}"
        async with queue.pipeline() as commands:
            count, _, total, _ = await commands.incr(key).expire(key, 65).incr(
                f"mirro:ai:total:{minute}"
            ).expire(f"mirro:ai:total:{minute}", 65).execute()
    except RedisError:
        raise HTTPException(503, "Job service unavailable")
    if count > 12 or total > 40:
        raise HTTPException(429, "Too many requests. Try again in one minute.")


@router.post("/jobs")
async def submit(board_id: str, body: Request, user_id: UserID):
    await authorize(board_id, user_id, EDIT)
    if body.kind == "diagram" and not body.prompt.strip():
        raise HTTPException(422, "Describe your diagram")
    if body.kind == "cluster" and not body.object_ids:
        raise HTTPException(422, "Select sticky notes first")
    await quota(user_id)
    state = await realtime(board_id, "state")
    async with engine.begin() as conn:
        row = (await conn.execute(jobs.insert().values(
            board_id=board_id, user_id=user_id, kind=body.kind,
            request={**body.model_dump(), "generation": state["generation"],
                     "positioned": bool(body.model_fields_set & {"x", "y"})}
        ).returning(*job_fields))).mappings().one()
    try:
        await queue.xadd(STREAM, {"id": row.id})
    except RedisError:
        # The worker repairs the gap between Postgres commit and XADD.
        pass
    return row


@router.get("/jobs/{job_id}")
async def status(board_id: str, job_id: str, user_id: UserID):
    await authorize(board_id, user_id)
    async with engine.connect() as conn:
        row = (await conn.execute(sa.select(*job_fields).where(
            jobs.c.id == job_id, jobs.c.board_id == board_id
        ))).mappings().first()
    if not row:
        raise HTTPException(404, "Unknown AI job")
    return row


@router.post("/transcribe")
async def transcribe(board_id: str, user_id: UserID, file: UploadFile):
    await authorize(board_id, user_id, EDIT)
    key = os.getenv("PASCAL_API_KEY")
    if not key:
        raise HTTPException(503, "Set PASCAL_API_KEY to enable voice notes")
    await quota(user_id)
    audio = await file.read(10_000_001)
    if not audio or len(audio) > 10_000_000:
        raise HTTPException(422, "Record a clip up to 10 MB")
    base = PASCAL_BASE
    try:
        async with httpx.AsyncClient(timeout=60, trust_env=False) as client:
            response = await client.post(
                base + "/audio/transcriptions", headers={"Authorization": f"Bearer {key}"},
                files={"file": ("voice.mp4" if file.content_type == "audio/mp4" else "voice.webm", audio, file.content_type or "audio/webm")},
                data={"model": os.getenv("PASCAL_MODEL", "whisper-large-v3-turbo"), "response_format": "json"},
            )
            response.raise_for_status()
            text = response.json()["text"].strip()
    except (httpx.HTTPError, ValueError, KeyError, AttributeError):
        raise HTTPException(502, "Could not transcribe this recording")
    if not text:
        raise HTTPException(422, "No speech detected")
    return {"text": text}
