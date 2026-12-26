"""Object threads and durable mention/reply inboxes."""
import re

import sqlalchemy as sa
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from bridge import realtime, segment
from db import comments, engine, members, notifications, users
from security import COMMENT, UserID, authorize

router = APIRouter(prefix="/api")


class NewComment(BaseModel):
    object_id: str = Field(min_length=1, max_length=128)
    text: str = Field(min_length=1, max_length=5000, pattern=r"^[^\x00]+$")
    parent_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{1,128}$")
    mentions: list[str] = Field(default_factory=list, max_length=100)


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
async def comment(board_id: str, body: NewComment, user_id: UserID):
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
        cid = await conn.scalar(comments.insert().values(
            board_id=board_id, object_id=body.object_id, user_id=user_id,
            parent_id=body.parent_id, text=body.text.strip()
        ).returning(comments.c.id))
        recipients = set(body.mentions)
        if replies_to:
            recipients.add(replies_to)
        people_query = sa.select(users.c.id, users.c.name).join(members).where(
            members.c.board_id == board_id, users.c.id != user_id
        )
        named = "@" in body.text
        if not named:
            people_query = people_query.where(users.c.id.in_([segment(i) for i in recipients]))
        people = await conn.execute(people_query) if named or recipients else []
        messages = []
        for person in people:
            mentioned = person.id in body.mentions or named and re.search(
                rf"(?<!\w)@{re.escape(person.name)}(?!\w)", body.text, re.I
            )
            if mentioned or person.id == replies_to:
                messages.append(dict(
                    user_id=person.id, comment_id=cid, kind="mention" if mentioned else "reply"
                ))
        if messages:
            await conn.execute(notifications.insert(), messages)
        return (await conn.execute(thread.where(comments.c.id == cid))).mappings().one()


@router.get("/notifications")
async def inbox(user_id: UserID):
    # The membership join also hides messages after board access is revoked.
    query = (
        sa.select(notifications, comments.c.board_id, comments.c.object_id, comments.c.text, users.c.name)
        .select_from(notifications).join(comments).join(users, users.c.id == comments.c.user_id)
        .join(members, members.c.board_id == comments.c.board_id)
        .where(notifications.c.user_id == user_id, members.c.user_id == user_id)
        .order_by(notifications.c.created_at.desc()).limit(100)
    )
    async with engine.connect() as conn:
        return {"notifications": (await conn.execute(query)).mappings().all()}


@router.post("/notifications/{notification_id}/read")
async def mark(notification_id: str, user_id: UserID):
    async with engine.begin() as conn:
        await conn.execute(notifications.update().where(
            notifications.c.user_id == user_id, notifications.c.id == notification_id
        ).values(read=True))
    return {"ok": True}
