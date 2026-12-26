"""Accounts, workspace roles, board access and evaluation users."""
import hashlib
import os
import secrets
from typing import Annotated, Literal

import sqlalchemy as sa
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, StringConstraints
from sqlalchemy.dialects.postgresql import insert

from db import boards, engine, members, shares, users, uuid, workspace_members, workspaces
from security import (
    EDIT, OWNER, UserID, authorize, board_query, hash_password, issue,
    profile, require_internal, verify_password,
)


router = APIRouter()
Email = Annotated[str, StringConstraints(strip_whitespace=True, to_lower=True, max_length=254, pattern=r"^[^\s@]+@[^\s@]+\.[^\s@]+$")]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]


class Credentials(BaseModel):
    email: Email
    password: str = Field(min_length=8, max_length=256)


class Register(Credentials):
    name: Name


class Title(BaseModel):
    name: Name


class NewBoard(Title):
    workspace_id: str | None = None


class Role(BaseModel):
    role: Literal["viewer", "commenter", "editor"]


class Invite(Role):
    email: Email


class Join(BaseModel):
    token: str = Field(min_length=10, max_length=128)


async def workspace(conn, owner: str, name: str):
    row = (await conn.execute(workspaces.insert().values(
        owner_id=owner, name=name
    ).returning(workspaces))).mappings().one()
    await conn.execute(workspace_members.insert().values(workspace_id=row.id, user_id=owner, role="owner"))
    return row


async def make_board(conn, workspace_id: str, name: str):
    board_id = uuid()
    await conn.execute(boards.insert().values(id=board_id, workspace_id=workspace_id, name=name))
    await conn.execute(members.insert().from_select(
        ["board_id", "user_id", "role"],
        sa.select(sa.literal(board_id), workspace_members.c.user_id, workspace_members.c.role)
        .where(workspace_members.c.workspace_id == workspace_id)
    ))
    return board_id


@router.post("/api/auth/register")
async def register(body: Register):
    encoded = await hash_password(body.password)
    async with engine.begin() as conn:
        user_id = await conn.scalar(insert(users).values(
            email=body.email.lower(), name=body.name, password_hash=encoded
        ).on_conflict_do_nothing().returning(users.c.id))
        if not user_id:
            raise HTTPException(409, "Email already registered")
        await workspace(conn, user_id, f"{body.name}'s workspace")
    return {"token": issue(user_id), "user": await profile(user_id)}


@router.post("/api/auth/login")
async def login(body: Credentials):
    async with engine.connect() as conn:
        record = (await conn.execute(sa.select(users).where(
            users.c.email == body.email.lower()
        ))).mappings().first()
    if not record or not record.password_hash or not await verify_password(record.password_hash, body.password):
        raise HTTPException(401, "Incorrect email or password")
    return {"token": issue(record.id), "user": await profile(record.id)}


@router.get("/api/me")
async def me(user_id: UserID):
    return await profile(user_id)


@router.get("/api/workspaces")
async def list_workspaces(user_id: UserID):
    async with engine.connect() as conn:
        rows = (await conn.execute(
            sa.select(workspaces, workspace_members.c.role).join(workspace_members)
            .where(workspace_members.c.user_id == user_id).order_by(workspaces.c.created_at)
        )).mappings().all()
    return {"workspaces": rows}


@router.post("/api/workspaces")
async def create_workspace(body: Title, user_id: UserID):
    async with engine.begin() as conn:
        return await workspace(conn, user_id, body.name)


async def lock_workspace(conn, workspace_id: str, user_id: str, roles=OWNER):
    # Membership edits serialize with board creation so a concurrently created
    # board cannot miss a workspace role change.
    role = await conn.scalar(sa.select(workspace_members.c.role).join(workspaces).where(
        workspace_members.c.workspace_id == workspace_id, workspace_members.c.user_id == user_id
    ).with_for_update(of=workspaces))
    if role not in roles:
        raise HTTPException(403, "Insufficient workspace permissions")


def member_list(table):
    return sa.select(users.c.id, users.c.name, table.c.role).join(table).order_by(users.c.name)


@router.get("/api/workspaces/{workspace_id}/members")
async def workspace_users(workspace_id: str, user_id: UserID):
    async with engine.begin() as conn:
        await lock_workspace(conn, workspace_id, user_id)
        rows = (await conn.execute(member_list(workspace_members).where(
            workspace_members.c.workspace_id == workspace_id
        ))).mappings().all()
        return {"members": rows}


@router.post("/api/workspaces/{workspace_id}/members")
async def invite(workspace_id: str, body: Invite, user_id: UserID):
    async with engine.begin() as conn:
        await lock_workspace(conn, workspace_id, user_id)
        target = await conn.scalar(sa.select(users.c.id).where(users.c.email == body.email.lower()))
        if not target:
            raise HTTPException(404, "Ask them to register with this email first")
        if target == user_id:
            raise HTTPException(400, "Cannot change workspace owner")
        await conn.execute(insert(workspace_members).values(
            workspace_id=workspace_id, user_id=target, role=body.role
        ).on_conflict_do_update(index_elements=["workspace_id", "user_id"], set_={"role": body.role}))
        await conn.execute(insert(members).from_select(
            ["board_id", "user_id", "role"],
            sa.select(boards.c.id, sa.literal(target), sa.literal(body.role)).where(
                boards.c.workspace_id == workspace_id
            ),
        ).on_conflict_do_update(
            index_elements=["board_id", "user_id"], set_={"role": body.role},
            where=members.c.inherited,
        ))
    return {"ok": True}


@router.delete("/api/workspaces/{workspace_id}/members/{target}")
async def uninvite(workspace_id: str, target: str, user_id: UserID):
    async with engine.begin() as conn:
        await lock_workspace(conn, workspace_id, user_id)
        if target == user_id:
            raise HTTPException(400, "Cannot remove owner")
        await conn.execute(workspace_members.delete().where(
            workspace_members.c.workspace_id == workspace_id, workspace_members.c.user_id == target
        ))
        await conn.execute(members.delete().where(
            members.c.user_id == target, members.c.inherited, members.c.board_id.in_(
                sa.select(boards.c.id).where(boards.c.workspace_id == workspace_id)
            )
        ))
    return {"ok": True}


@router.get("/api/boards")
async def list_boards(user_id: UserID):
    async with engine.connect() as conn:
        rows = (await conn.execute(board_query.where(
            members.c.user_id == user_id
        ).order_by(boards.c.updated_at.desc()))).mappings().all()
    return {"boards": rows}


@router.post("/api/boards")
async def new_board(body: NewBoard, user_id: UserID):
    async with engine.begin() as conn:
        space_id = body.workspace_id or await conn.scalar(sa.select(workspaces.c.id).where(
            workspaces.c.owner_id == user_id
        ).order_by(workspaces.c.created_at).limit(1))
        await lock_workspace(conn, space_id, user_id, EDIT)
        board_id = await make_board(conn, space_id, body.name)
    return await authorize(board_id, user_id)


@router.get("/api/boards/{board_id}")
async def get_board(board_id: str, user_id: UserID):
    return await authorize(board_id, user_id)


@router.patch("/api/boards/{board_id}")
async def rename_board(board_id: str, body: Title, user_id: UserID):
    await authorize(board_id, user_id, EDIT)
    async with engine.begin() as conn:
        await conn.execute(boards.update().where(boards.c.id == board_id).values(name=body.name, updated_at=sa.func.now()))
    return await authorize(board_id, user_id)


@router.delete("/api/boards/{board_id}")
async def delete_board(board_id: str, user_id: UserID):
    await authorize(board_id, user_id, OWNER)
    async with engine.begin() as conn:
        await conn.execute(boards.delete().where(boards.c.id == board_id))
    return {"ok": True}


@router.get("/api/boards/{board_id}/members")
async def board_users(board_id: str, user_id: UserID):
    await authorize(board_id, user_id)
    async with engine.connect() as conn:
        rows = (await conn.execute(member_list(members).where(members.c.board_id == board_id))).mappings().all()
    return {"members": rows}


@router.patch("/api/boards/{board_id}/members/{target}")
async def set_role(board_id: str, target: str, body: Role, user_id: UserID):
    await authorize(board_id, user_id, OWNER)
    async with engine.begin() as conn:
        res = await conn.execute(members.update().where(
            members.c.board_id == board_id, members.c.user_id == target, members.c.role != "owner"
        ).values(role=body.role, inherited=False))
        if not res.rowcount:
            raise HTTPException(404, "No editable membership found")
    return {"ok": True}


@router.delete("/api/boards/{board_id}/members/{target}")
async def remove_member(board_id: str, target: str, user_id: UserID):
    await authorize(board_id, user_id, OWNER)
    async with engine.begin() as conn:
        await conn.execute(members.delete().where(
            members.c.board_id == board_id, members.c.user_id == target, members.c.role != "owner"
        ))
    return {"ok": True}


def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


@router.post("/api/boards/{board_id}/shares")
async def share(board_id: str, body: Role, user_id: UserID):
    await authorize(board_id, user_id, OWNER)
    token = secrets.token_urlsafe(32)
    async with engine.begin() as conn:
        share_id = await conn.scalar(shares.insert().values(
            board_id=board_id, token_hash=digest(token), role=body.role
        ).returning(shares.c.id))
    return {"token": token, "id": share_id}


@router.get("/api/boards/{board_id}/shares")
async def list_shares(board_id: str, user_id: UserID):
    await authorize(board_id, user_id, OWNER)
    async with engine.connect() as conn:
        rows = (await conn.execute(sa.select(shares.c.id, shares.c.role, shares.c.created_at)
                                   .where(shares.c.board_id == board_id))).mappings().all()
    return {"shares": rows}


@router.delete("/api/boards/{board_id}/shares/{share_id}")
async def revoke(board_id: str, share_id: str, user_id: UserID):
    await authorize(board_id, user_id, OWNER)
    async with engine.begin() as conn:
        await conn.execute(shares.delete().where(shares.c.board_id == board_id, shares.c.id == share_id))
    return {"ok": True}


@router.post("/api/join")
async def redeem(body: Join, user_id: UserID):
    async with engine.begin() as conn:
        link = (await conn.execute(sa.select(shares).where(
            shares.c.token_hash == digest(body.token)
        ).with_for_update(read=True))).mappings().first()
        if not link:
            raise HTTPException(404, "Invalid or revoked invite")
        lower = {"editor": ["viewer", "commenter"], "commenter": ["viewer"], "viewer": []}
        await conn.execute(insert(members).values(
            board_id=link.board_id, user_id=user_id, role=link.role, inherited=False
        ).on_conflict_do_update(
            index_elements=["board_id", "user_id"], set_={"role": link.role, "inherited": False},
            where=members.c.role.in_(lower[link.role]),
        ))
    return await authorize(link.board_id, user_id)


@router.get("/internal/boards/{board_id}/access", dependencies=[Depends(require_internal)])
async def access(board_id: str, user_id: UserID):
    board = await authorize(board_id, user_id)
    user = await profile(user_id)
    return {"role": board.role, "user": {"id": user_id, "name": user["name"]}}


def eval_enabled():
    if os.getenv("ENABLE_EVAL", "").lower() not in ("1", "yes", "true"):
        raise HTTPException(404, "Evaluation hooks disabled")


@router.post("/api/eval/session", dependencies=[Depends(eval_enabled)])
async def evaluation():
    ids = {role: uuid() for role in ("owner", "editor", "commenter", "viewer")}
    async with engine.begin() as conn:
        await conn.execute(users.insert(), [
            {"id": uid, "name": role.capitalize(), "email": f"{uid}@eval.invalid"}
            for role, uid in ids.items()
        ])
        space = await workspace(conn, ids["owner"], "Evaluation")
        board_id = await make_board(conn, space.id, "Evaluation board")
        await conn.execute(members.insert(), [
            {"board_id": board_id, "user_id": uid, "role": role, "inherited": False}
            for role, uid in ids.items() if role != "owner"
        ])
    return {"board_id": board_id, **{f"{role}_token": issue(uid) for role, uid in ids.items()}}
