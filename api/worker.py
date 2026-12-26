"""Redis Streams consumer. PostgreSQL tracks delivery attempts and durable results."""
import asyncio
import hashlib
import json
import logging
from pathlib import Path
import signal
import sys
import tempfile
import time

import sqlalchemy as sa
from fastapi import HTTPException
from redis.exceptions import ResponseError

import bridge
from bridge import realtime
from db import comments, engine, initialize, jobs, members, uuid
from facilitation import GROUP, STREAM, queue
from plans import Critique, Problem, generate, mutations, select_inputs
from security import EDIT, authorize, require_config

log = logging.getLogger("mirro.worker")
consumer = uuid()
ATTEMPT_TIMEOUT = 95
LEASE = 120  # seconds, longer than the hard timeout of each attempt
TERMINAL = ("completed", "failed")
HEARTBEAT = Path(tempfile.gettempdir()) / "mirro-worker-heartbeat"


def stale(seconds):
    return jobs.c.updated_at < sa.func.now() - sa.func.make_interval(0, 0, 0, 0, 0, 0, seconds)


def trimmed():
    # Only keep the user's request and the public result once a job terminates.
    return jobs.c.request.delete_path(["provider_output"]).delete_path(["prepared"])


async def claim(job_id):
    async with engine.begin() as conn:
        job = (await conn.execute(sa.select(jobs).where(
            jobs.c.id == job_id
        ).with_for_update())).mappings().first()
        if not job or job.status in TERMINAL:
            return None
        if job.status != "queued" and not await conn.scalar(
            sa.select(stale(LEASE)).where(jobs.c.id == job_id)
        ):
            return None
        if job.attempts >= 2:
            # A crashed worker may have committed a Yjs edit without saving
            # completion. Renew only a read-only reconciliation lease. Never
            # submit a third model call or document mutation.
            if "prepared" in job.request:
                return (await conn.execute(jobs.update().where(jobs.c.id == job_id).values(
                    status="applying", progress=85, updated_at=sa.func.now()
                ).returning(jobs))).mappings().one()
            await conn.execute(jobs.update().where(jobs.c.id == job_id).values(
                status="failed", progress=100, request=trimmed(),
                error="Worker interrupted twice. Please retry.", updated_at=sa.func.now()
            ))
            return None
        return (await conn.execute(jobs.update().where(jobs.c.id == job_id).values(
            status="processing", progress=15, attempts=job.attempts + 1, updated_at=sa.func.now()
        ).returning(jobs))).mappings().one()


def owns(job):
    # An expired worker cannot overwrite progress from its replacement.
    return sa.and_(jobs.c.id == job.id, jobs.c.attempts == job.attempts,
                   jobs.c.status.in_(("processing", "generating", "applying")))


async def advance(job, status, progress, **extra):
    if status in TERMINAL:
        extra["request"] = trimmed()
    async with engine.begin() as conn:
        res = await conn.execute(jobs.update().where(owns(job)).values(
            status=status, progress=progress, updated_at=sa.func.now(), **extra
        ))
        if not res.rowcount:
            raise Problem("Job ownership changed")


async def leave_comments(job, output, inputs):
    if not output.suggestions:
        raise Problem("The critique did not identify any suggestions")
    values = []
    for advice in output.suggestions[:8]:
        if advice.comment and 0 <= advice.item < len(inputs):
            oid = inputs[advice.item]["id"]
            values.append(dict(
                id=uuid(), ai=True, text=advice.comment[:5000], user_id=job.user_id,
                board_id=job.board_id, object_id=oid,
            ))
    if not values:
        raise Problem("The diagram changed. Run the critique again.")
    # Both the completion marker and the comments commit together.
    async with engine.begin() as conn:
        if not await conn.scalar(sa.select(members.c.user_id).where(
            members.c.board_id == job.board_id, members.c.user_id == job.user_id,
            members.c.role.in_(EDIT)
        ).with_for_update(read=True)):
            raise Problem("You no longer have permission to apply this critique.")
        res = await conn.execute(jobs.update().where(owns(job)).values(
            status="completed", progress=100, request=trimmed(), updated_at=sa.func.now(),
            result={"comment_ids": [comment["id"] for comment in values]},
        ))
        if res.rowcount:
            await conn.execute(comments.insert(), values)


async def allowed(job):
    await authorize(job.board_id, job.user_id, EDIT)
    state = await realtime(job.board_id, "state")
    if job.request["generation"] != state["generation"]:
        raise Problem("This board was restored. Please submit your request again.")


def fingerprint(inputs):
    encoded = json.dumps(inputs, separators=(",", ":"), sort_keys=True).encode()
    return hashlib.sha256(encoded).hexdigest()


async def read_snapshot(job):
    snapshot = await realtime(job.board_id, "objects")
    generation = job.request["generation"]
    if snapshot.get("generation", generation) != generation:
        raise Problem("This board was restored. Please submit your request again.")
    return snapshot


async def verify_inputs(job, request):
    snapshot = await read_snapshot(job)
    current = select_inputs(request, snapshot["objects"])
    if request.get("input_hash") != fingerprint(current):
        raise Problem("The source content changed. Try again.")
    return snapshot.get("revision")


async def already_applied(job, prepared):
    # A Node commit and a PostgreSQL job completion are separate transactions.
    # Reconcile a lost HTTP response without replaying edits on a changed board.
    operations = (await realtime(job.board_id, "ai"))["operations"]
    if any(op["operation_id"] == job.id for op in operations):
        await advance(job, "completed", 100, result={**prepared["result"], "operation_id": job.id})
        return True
    return False


async def perform(job):
    await allowed(job)
    request = job.request
    if "prepared" in request:
        # On ambiguous delivery after a network failure, replay the exact payload
        # under the same idempotency key. Never regenerate a second diagram.
        prepared = request["prepared"]
        if await already_applied(job, prepared):
            return
        revision = await verify_inputs(job, request)
        await allowed(job)
        await advance(job, "applying", 85)
    else:
        objects = (await read_snapshot(job))["objects"]
        if objects and job.kind in ("summary", "diagram") and not request.get("positioned"):
            # Keep new AI outputs beside existing work unless the caller specified a location.
            request = {
                **request, "x": max(o["x"] + max(0, o["w"]) for o in objects) + 80,
                "y": min(o["y"] for o in objects),
            }
        inputs = select_inputs(request, objects)
        digest = fingerprint(inputs)
        if request.get("input_hash", digest) != digest:
            raise Problem("The source content changed. Try again.")
        request = {**request, "input_hash": digest}
        await advance(job, "generating", 40, request=request)
        output = await generate({**request, "job_id": job.id}, inputs)
        revision = await verify_inputs(job, request)
        await allowed(job)
        if isinstance(output, Critique):
            await advance(job, "applying", 85)
            return await leave_comments(job, output, inputs)
        edits, result = mutations(output, inputs, request)
        prepared = {"edits": edits, "result": result}
        request.pop("provider_output", None)
        await advance(job, "applying", 85, request={**request, "prepared": prepared})
    guard = {"expected_revision": revision} if revision is not None and job.kind != "diagram" else {}
    response = await realtime(job.board_id, "ai", {
        "job_id": job.id, "generation": request["generation"], **guard, **prepared["edits"],
    }, "POST")
    await advance(job, "completed", 100, result={**prepared["result"], "operation_id": response["operation_id"]})


async def settle_last_attempt(job):
    # perform() persists the prepared result before the POST. It may have
    # been generated during this attempt, so use the current durable value.
    async with engine.connect() as conn:
        request = await conn.scalar(sa.select(jobs.c.request).where(owns(job)))
    if not request:
        return
    prepared = request.get("prepared")
    if prepared and await already_applied(job, prepared):
        return
    await advance(job, "failed", 100, error="Unable to complete this request. Try again.")


async def process(message_id, fields):
    job_id = fields.get("id")
    job = await claim(job_id) if job_id else None
    if job and job.status == "applying":
        # If Node is unavailable, leave this delivery pending for recovery.
        await settle_last_attempt(job)
    elif job:
        try:
            async with asyncio.timeout(ATTEMPT_TIMEOUT):
                await perform(job)
        except Exception as exc:
            log.warning("Job %s attempt %s failed (%s)", job.id, job.attempts, type(exc).__name__)
            fatal = isinstance(exc, Problem) or isinstance(exc, HTTPException) and exc.status_code < 500
            if not fatal and job.attempts < 2:
                await asyncio.sleep(1.5)
                await advance(job, "queued", 5)
                await queue.xadd(STREAM, {"id": job.id})
            elif not fatal:
                await settle_last_attempt(job)
            else:
                message = str(exc) if isinstance(exc, Problem) else "Unable to complete this request. Try again."
                await advance(job, "failed", 100, error=message)
    async with queue.pipeline(transaction=True) as pipeline:
        await pipeline.xack(STREAM, GROUP, message_id).xdel(STREAM, message_id).execute()


async def recover(stop=None):
    # XPENDING + XCLAIM support Redis 6.0 as well as newer deployments.
    pending = await queue.xpending_range(STREAM, GROUP, "-", "+", 50)
    for entry in pending:
        if stop and stop.is_set():
            return
        if entry["time_since_delivered"] >= LEASE * 1000:
            messages = await queue.xclaim(STREAM, GROUP, consumer, LEASE * 1000, [entry["message_id"]])
            for message_id, fields in messages:
                await process(message_id, fields)
                HEARTBEAT.touch()
    # Repair a lost stream (including a restart between database commit and XADD).
    # Duplicates are safe because claim() checks the durable job row.
    # Recover lost dispatches promptly on an idle queue. Also allow the normal
    # lease interval when the queue never empties, to avoid starving old jobs.
    idle = await queue.xlen(STREAM) == 0
    due = sa.and_(jobs.c.status.not_in(TERMINAL), stale(LEASE))
    if idle:
        due = sa.or_(due, sa.and_(jobs.c.status == "queued", stale(15)))
    async with engine.begin() as conn:
        ids = (await conn.execute(sa.select(jobs.c.id).where(
            due
        ).order_by(jobs.c.updated_at).limit(50).with_for_update(skip_locked=True))).scalars().all()
        if ids:
            await conn.execute(jobs.update().where(jobs.c.id.in_(ids)).values(
                updated_at=sa.func.now(), status="queued"
            ))
    for job_id in ids:
        await queue.xadd(STREAM, {"id": job_id})


async def ensure_group():
    try:
        await queue.xgroup_create(STREAM, GROUP, id="0", mkstream=True)
    except ResponseError as exc:
        if "BUSYGROUP" not in str(exc):
            raise


async def run(stop=None):
    require_config()
    await initialize()
    next_recovery = 0
    while not stop or not stop.is_set():
        try:
            if time.monotonic() >= next_recovery:
                await ensure_group()
                HEARTBEAT.touch()
                await recover(stop)
                next_recovery = time.monotonic() + 15
            if stop and stop.is_set():
                break
            messages = await queue.xreadgroup(GROUP, consumer, {STREAM: ">"}, count=1, block=2000)
            HEARTBEAT.touch()
            if stop and stop.is_set():
                break  # The replacement reclaims this pending entry.
            for _, entries in messages:
                for message_id, fields in entries:
                    await process(message_id, fields)
        except Exception:
            log.exception("Failed consuming AI requests, reconnecting")
            next_recovery = 0
            await asyncio.sleep(2)


async def health():
    if not HEARTBEAT.exists() or time.time() - HEARTBEAT.stat().st_mtime > ATTEMPT_TIMEOUT + 30:
        raise SystemExit("Worker heartbeat is stale")
    async with asyncio.timeout(4):
        async with engine.connect() as conn:
            await conn.execute(sa.text("SELECT 1"))
        try:
            groups = await queue.xinfo_groups(STREAM)
        except ResponseError:
            groups = []
        if not any(group["name"] == GROUP for group in groups):
            raise SystemExit("Worker consumer group unavailable")


async def main():
    try:
        if sys.argv[1:] == ["--health"]:
            await health()
        else:
            stop = asyncio.Event()
            loop = asyncio.get_running_loop()
            if sys.platform != "win32":
                loop.add_signal_handler(signal.SIGTERM, stop.set)
            await run(stop)
    finally:
        await queue.aclose()
        await bridge.client.aclose()
        await engine.dispose()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    asyncio.run(main())
