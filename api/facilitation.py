"""Persist requests before dispatch. Worker recovery republishes overdue requests."""
import hashlib
import json
import os
import time
from typing import Annotated, Literal
from uuid import NAMESPACE_URL, uuid5

import httpx
import sqlalchemy as sa
from fastapi import APIRouter, Header, HTTPException, UploadFile
from pydantic import BaseModel, Field
from sqlalchemy.dialects.postgresql import insert
from redis.asyncio import Redis
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff
from redis.exceptions import RedisError

from bridge import realtime
from db import engine, jobs, uuid
from security import EDIT, UserID, authorize

router = APIRouter(prefix="/api/boards/{board_id}")
queue = Redis.from_url(
    os.getenv("REDIS_URL", "redis://localhost:6379/0"),
    decode_responses=True, socket_connect_timeout=2, socket_timeout=5,
    retry=Retry(NoBackoff(), 0),  # never silently replay a quota increment or XADD
)
STREAM = "mirro:ai"
PASCAL_BASE = "https://api.pascalai.tech/v1"
GROUP = "workers"
job_fields = [jobs.c.id, jobs.c.kind, jobs.c.status, jobs.c.progress, jobs.c.error, jobs.c.result]


class Request(BaseModel):
    kind: Literal["cluster", "diagram", "summary", "critique"]
    prompt: str = Field(default="", max_length=4000, pattern=r"^[^\x00]*$")
    object_ids: list[Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,128}$")]] = Field(
        default_factory=list, max_length=2000
    )
    x: float = Field(default=100, ge=-1e7, le=1e7)
    y: float = Field(default=100, ge=-1e7, le=1e7)


# A throttled caller must not consume the shared capacity of other users.
QUOTA = """
if tonumber(redis.call('GET', KEYS[1]) or '0') >= 12 or
   tonumber(redis.call('GET', KEYS[2]) or '0') >= 40 then
    return 0
end
for _, key in ipairs(KEYS) do
    if redis.call('INCR', key) == 1 then redis.call('EXPIRE', key, 65) end
end
return 1
"""


async def quota(user_id):
    try:
        minute = int(time.time()) // 60
        key = f"{STREAM}:requests:{minute}:{user_id}"
        accepted = await queue.eval(QUOTA, 2, key, f"{STREAM}:total:{minute}")
    except RedisError:
        raise HTTPException(503, "Job service unavailable")
    if not accepted:
        raise HTTPException(429, "Too many requests. Try again in one minute.",
                            headers={"Retry-After":str(60-int(time.time())%60)})


async def replay(conn, job_id, digest):
    row = (await conn.execute(sa.select(
        *job_fields, jobs.c.request["submission_hash"].astext.label("digest")
    ).where(jobs.c.id == job_id))).mappings().first()
    if row is None:
        return None
    if row.digest != digest:
        raise HTTPException(409, "Idempotency key already used for another request.")
    return {field.name: row[field.name] for field in job_fields}


@router.post("/jobs")
async def submit(board_id: str, body: Request, user_id: UserID,
                 idempotency_key: Annotated[str | None, Header(pattern=r"^[A-Za-z0-9_.:-]{1,128}$")] = None):
    await authorize(board_id, user_id, EDIT)
    if body.kind == "diagram" and not body.prompt.strip():
        raise HTTPException(422, "Describe your diagram")
    if body.kind == "cluster" and not body.object_ids:
        raise HTTPException(422, "Select sticky notes first")
    request = {**body.model_dump(), "positioned": bool(body.model_fields_set & {"x", "y"})}
    digest = hashlib.sha256(json.dumps(request, sort_keys=True).encode()).hexdigest()
    job_id = uuid()
    if idempotency_key:
        job_id = str(uuid5(NAMESPACE_URL, json.dumps(["mirro", board_id, user_id, idempotency_key])))
        async with engine.connect() as conn:
            existing = await replay(conn, job_id, digest)
            if existing:
                return existing
    await quota(user_id)
    state = await realtime(board_id, "state")
    async with engine.begin() as conn:
        # A workspace or board owner may revoke access during the remote read.
        # Keep the membership stable through the commit that admits a new job.
        await authorize(board_id, user_id, EDIT, transaction=conn)
        row = (await conn.execute(insert(jobs).values(
            id=job_id, board_id=board_id, user_id=user_id, kind=body.kind,
            request={**request, "generation":state["generation"], "submission_hash":digest}
        ).on_conflict_do_nothing(index_elements=[jobs.c.id]).returning(*job_fields))).mappings().first()
        if row is None:  # A simultaneous submit won the primary-key race.
            return await replay(conn, job_id, digest)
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
    audio = await file.read(10_000_001)
    if not audio or len(audio) > 10_000_000:
        raise HTTPException(422, "Record a clip up to 10 MB")
    await quota(user_id)
    base = PASCAL_BASE
    try:
        async with httpx.AsyncClient(timeout=60, trust_env=False) as client:
            response = await client.post(
                base + "/audio/transcriptions", headers={"Authorization": f"Bearer {key}"},
                files={"file": ("voice.mp4" if (file.content_type or "").split(";")[0] == "audio/mp4" else "voice.webm", audio, file.content_type or "audio/webm")},
                data={"model": os.getenv("PASCAL_MODEL", "whisper-large-v3-turbo"), "response_format": "json"},
            )
            response.raise_for_status()
            text = response.json()["text"]
            # The browser inserts the result into a Y.Text field with a
            # 100,000 UTF-16 code-unit limit. Reject invalid provider data here.
            if not isinstance(text, str) or "\x00" in text or len(text.encode("utf-16-le")) > 200_000:
                raise ValueError("Invalid transcription")
            text = text.strip()
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        raise HTTPException(502, "Could not transcribe this recording") from None
    if not text:
        raise HTTPException(422, "No speech detected")
    return {"text": text}
