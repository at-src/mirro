"""Object threads and durable mention/reply inboxes."""
import asyncio
import json
import re
from typing import Annotated
from uuid import NAMESPACE_URL, uuid5

import sqlalchemy as sa
from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel, Field
from redis.exceptions import RedisError
from sqlalchemy.dialects.postgresql import insert

from bridge import realtime, segment
from db import boards, comments, engine, members, notifications, users, uuid
from security import COMMENT, UserID, authorize

router = APIRouter(prefix="/api")


class NewComment(BaseModel):
    object_id: str = Field(min_length=1, max_length=128)
    text: str = Field(min_length=1, max_length=5000, pattern=r"^[^\x00]+$")
    parent_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{1,128}$")
    mentions: list[Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-]{1,128}$")]] = Field(default_factory=list, max_length=100)


async def announce(request: Request, board_id: str | None, recipients: list[str]):
    """Best-effort invalidation after commit. Never publish private comment content."""
    redis = request.app.state.redis
    if redis is None:
        return
    topic = "mirro:realtime:v1:" + str(redis.connection_pool.connection_kwargs.get("db", 0))
    event = json.dumps({"board": board_id, "discussion": True, "recipients": recipients})
    try:
        await asyncio.wait_for(redis.publish(topic, event), timeout=0.35)
    except (RedisError, TimeoutError):
        # The transaction already succeeded. Polling and reconnect recover missed hints.
        pass


thread = sa.select(comments, users.c.name).join(users)


@router.get("/boards/{board_id}/comments")
async def list_comments(board_id: str, user_id: UserID):
    await authorize(board_id, user_id)
    async with engine.connect() as conn:
        rows = (await conn.execute(thread.where(
            comments.c.board_id == board_id
        ).order_by(comments.c.created_at))).mappings().all()
    return {"comments": rows}


@router.post("/boards/{board_id}/comments")
async def comment(board_id: str, body: NewComment, user_id: UserID, request: Request,
                  idempotency_key: Annotated[str | None, Header(pattern=r"^[A-Za-z0-9_.:-]{1,128}$")] = None):
    await authorize(board_id, user_id, COMMENT)
    if not body.text.strip():
        raise HTTPException(422, "Enter a message")
    # Validate the anchor without transferring and decoding an entire board.
    await realtime(board_id, "objects/" + segment(body.object_id))
    async with engine.begin() as conn:
        # Recheck after the outbound request. Membership may have changed.
        await authorize(board_id, user_id, COMMENT, transaction=conn)
        replies_to = None
        if body.parent_id:
            replies_to = await conn.scalar(sa.select(comments.c.user_id).where(
                comments.c.board_id == board_id, comments.c.object_id == body.object_id,
                comments.c.id == body.parent_id, comments.c.parent_id.is_(None)
            ))
            if not replies_to:
                raise HTTPException(404, "Thread missing")
        cid = str(uuid5(NAMESPACE_URL, json.dumps(["mirro-comment", board_id, user_id, idempotency_key]))) if idempotency_key else uuid()
        created = await conn.scalar(insert(comments).values(
            id=cid, board_id=board_id, object_id=body.object_id, user_id=user_id,
            parent_id=body.parent_id, text=body.text.strip()
        ).on_conflict_do_nothing(index_elements=[comments.c.id]).returning(comments.c.id))
        saved = (await conn.execute(thread.where(comments.c.id == cid))).mappings().one()
        if not created:
            if (saved.object_id, saved.text, saved.parent_id) != (body.object_id, body.text.strip(), body.parent_id):
                raise HTTPException(409, "Comment key already used")
            return saved
        recipients = set(body.mentions)
        if replies_to:
            recipients.add(replies_to)
        people_query = sa.select(users.c.id, users.c.name).join(members).where(
            members.c.board_id == board_id
        )
        named = "@" in body.text
        if not named:
            people_query = people_query.where(users.c.id.in_(recipients))
        people = (await conn.execute(people_query)).all() if named or recipients else []
        # Resolve typed names longest first. A dropdown choice disambiguates
        # identical display names, including when the sender picked themselves.
        chosen = set(body.mentions)
        names = {}
        for person in people:
            names.setdefault(person.name.casefold(), []).append(person.id)
        if named and names:
            alternatives = "|".join(re.escape(n) for n in sorted(names, key=len, reverse=True))
            for match in re.finditer(r"(?<!\w)@(" + alternatives + r")(?!\w)", body.text.casefold()):
                candidates = names[match[1]]
                if len(candidates) == 1:
                    chosen.add(candidates[0])
        messages = []
        for person in people:
            if person.id == user_id:
                continue
            mentioned = person.id in chosen
            if mentioned or person.id == replies_to:
                messages.append(dict(
                    user_id=person.id, comment_id=cid, kind="mention" if mentioned else "reply"
                ))
        if messages:
            await conn.execute(notifications.insert(), messages)
    await announce(request, board_id, [m["user_id"] for m in messages])
    return saved


@router.get("/notifications")
async def inbox(user_id: UserID):
    # The membership join also hides messages after board access is revoked.
    query = (
        sa.select(notifications, comments.c.board_id, comments.c.object_id, comments.c.text, users.c.name,
                  boards.c.name.label("board_name"),
                  sa.func.count().filter(notifications.c.read.is_(False)).over().label("unread_count"))
        .select_from(notifications).join(comments).join(users, users.c.id == comments.c.user_id)
        .join(boards, boards.c.id == comments.c.board_id)
        .join(members, members.c.board_id == comments.c.board_id)
        .where(notifications.c.user_id == user_id, members.c.user_id == user_id)
        .order_by(notifications.c.read, notifications.c.created_at.desc()).limit(100)
    )
    async with engine.connect() as conn:
        rows = [dict(row) for row in (await conn.execute(query)).mappings()]
        count = rows[0]["unread_count"] if rows else 0
        for row in rows:
            del row["unread_count"]
        return {"notifications": rows, "unread_count": count}


def mark_read(user_id: str):
    accessible = sa.select(comments.c.id).join(members, members.c.board_id == comments.c.board_id).where(
        members.c.user_id == user_id, comments.c.id == notifications.c.comment_id
    ).exists()
    return notifications.update().where(notifications.c.user_id == user_id, accessible).values(read=True)


@router.post("/notifications/read-all")
async def mark_all(user_id: UserID, request: Request):
    async with engine.begin() as conn:
        result = await conn.execute(mark_read(user_id).where(notifications.c.read.is_(False)))
    if result.rowcount:
        await announce(request, None, [user_id])
    return {"updated": result.rowcount}


@router.post("/notifications/{notification_id}/read")
async def mark(notification_id: str, user_id: UserID, request: Request):
    async with engine.begin() as conn:
        found = await conn.scalar(mark_read(user_id).where(
            notifications.c.id == notification_id
        ).returning(notifications.c.id))
        if not found:
            raise HTTPException(404, "Notification unavailable")
    await announce(request, None, [user_id])
    return {"ok": True}
