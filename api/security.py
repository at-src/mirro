"""Shared access checks for HTTP routes, sockets, and delayed AI writes."""
import asyncio
from datetime import datetime, timedelta, timezone
import hmac
import os
from typing import Annotated

import jwt
import sqlalchemy as sa
from argon2 import PasswordHasher
from argon2.exceptions import VerificationError
from fastapi import Depends, Header, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from db import boards, engine, members, users


passwords = PasswordHasher()
hash_slots = asyncio.Semaphore(3)
bearer = HTTPBearer(auto_error=False)
EDIT = frozenset({"owner", "editor"})
COMMENT = EDIT | {"commenter"}
OWNER = frozenset({"owner"})


def require_config():
    if len(os.getenv("JWT_SECRET", "")) < 32 or not os.getenv("INTERNAL_SECRET"):
        raise RuntimeError("Set JWT_SECRET (at least 32 characters) and INTERNAL_SECRET")


def require_internal(x_internal_secret: Annotated[str, Header()] = ""):
    if not hmac.compare_digest(x_internal_secret.encode(), os.environ["INTERNAL_SECRET"].encode()):
        raise HTTPException(403, "Internal API only")


async def hash_password(password: str) -> str:
    # Limit simultaneous memory-hard hash work and keep it off the event loop.
    async with hash_slots:
        return await asyncio.to_thread(passwords.hash, password)


async def verify_password(encoded: str, password: str) -> bool:
    async with hash_slots:
        try:
            return await asyncio.to_thread(passwords.verify, encoded, password)
        except VerificationError:
            return False


def issue(user_id: str) -> str:
    now = datetime.now(timezone.utc)
    return jwt.encode(
        {"sub": user_id, "iat": now, "exp": now + timedelta(days=7)},
        os.environ["JWT_SECRET"], algorithm="HS256",
    )


async def identity(credentials: HTTPAuthorizationCredentials | None = Depends(bearer)) -> str:
    if credentials:
        try:
            payload = jwt.decode(
                credentials.credentials, os.environ["JWT_SECRET"], algorithms=["HS256"],
                options={"require": ["sub", "exp"]},
            )
            return payload["sub"]
        except (jwt.InvalidTokenError, TypeError, ValueError):
            pass
    raise HTTPException(401, "Sign in again", headers={"WWW-Authenticate": "Bearer"})


UserID = Annotated[str, Depends(identity)]
board_query = sa.select(boards, members.c.role).join(members)


async def authorize(board_id: str, user_id: str, roles=None):
    async with engine.connect() as conn:
        row = (await conn.execute(
            board_query.where(boards.c.id == board_id, members.c.user_id == user_id)
        )).mappings().first()
    if not row or roles is not None and row.role not in roles:
        raise HTTPException(403, "You don't have permission to do that on this board")
    return row


async def profile(user_id: str):
    async with engine.connect() as conn:
        row = (await conn.execute(sa.select(
            users.c.id, users.c.name, users.c.email
        ).where(users.c.id == user_id))).mappings().first()
    if not row:
        raise HTTPException(401, "Unknown account")
    return dict(row)
