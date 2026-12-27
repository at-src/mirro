"""Accounts, workspace roles, board access and evaluation users."""
import hashlib
import hmac
import os
from typing import Annotated, Literal

import sqlalchemy as sa
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, StringConstraints
from sqlalchemy.dialects.postgresql import insert

from db import boards, engine, members, shares, users, uuid, workspace_members, workspaces
from security import (
    EDIT, OWNER, UserID, authorize, board_query, hash_password, issue,
    limit_auth, profile, require_internal, verify_password,
)


router = APIRouter()
Email = Annotated[str, StringConstraints(
    strip_whitespace=True, to_lower=True, max_length=254,
    pattern=r"^[^\s@\x00]+@[^\s@\x00]+\.[^\s@\x00]+$",
)]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120, pattern=r"^[^\x00-\x1f]+$")]


class Credentials(BaseModel):
    email: Email
    password: str = Field(min_length=8, max_length=256)


class Register(Credentials):
    name: Name


class Title(BaseModel):
    name: Name


class NewBoard(Title):
    workspace_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{1,128}$")


class Role(BaseModel):
    role: Literal["viewer", "commenter", "editor"]


class Invite(Role):
    email: Email


class ShareRequest(Role):
    # Copying a known link must not recreate it after another tab revokes it.
    existing_id: str | None = Field(default=None, max_length=128)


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
async def register(body: Register, request: Request):
    await limit_auth(request, body.email)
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
async def login(body: Credentials, request: Request):
    await limit_auth(request, body.email)
    async with engine.connect() as conn:
        record = (await conn.execute(sa.select(users).where(
            users.c.email == body.email.lower()
        ))).mappings().first()
    if not record or not record.password_hash:
        # Keep a missing account on the same memory-hard work path.
        await hash_password(body.password)
        raise HTTPException(401, "Incorrect email or password")
    if not await verify_password(record.password_hash, body.password):
        raise HTTPException(401, "Incorrect email or password")
    return {"token": issue(record.id), "user": {"id": record.id, "name": record.name, "email": record.email}}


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


@router.patch("/api/workspaces/{workspace_id}")
async def rename_workspace(workspace_id: str, body: Title, user_id: UserID):
    async with engine.begin() as conn:
        updated = (await conn.execute(workspaces.update().where(
            workspaces.c.id == workspace_id, workspaces.c.owner_id == user_id
        ).values(name=body.name).returning(workspaces))).mappings().first()
        if updated is None:
            raise HTTPException(403, "Only the workspace owner can rename it")
        return updated


@router.delete("/api/workspaces/{workspace_id}")
async def delete_workspace(workspace_id: str, user_id: UserID):
    async with engine.begin() as conn:
        # DELETE locks the same parent row as lock_workspace. Foreign keys
        # remove boards, membership and dependent data in this transaction.
        deleted = await conn.scalar(workspaces.delete().where(
            workspaces.c.id == workspace_id, workspaces.c.owner_id == user_id
        ).returning(workspaces.c.id))
        if not deleted:
            raise HTTPException(403, "Only the workspace owner can delete it")
    return {"ok": True}


async def lock_workspace(conn, workspace_id: str, user_id: str, roles=OWNER):
    # Membership edits serialize with board creation so a concurrently created
    # board cannot miss a workspace role change.
    # Acquire the lock first. READ COMMITTED gives the role lookup a fresh
    # snapshot if membership changed while waiting on another transaction.
    await conn.execute(sa.select(workspaces.c.id).where(workspaces.c.id == workspace_id).with_for_update())
    role = await conn.scalar(sa.select(workspace_members.c.role).where(
        workspace_members.c.workspace_id == workspace_id, workspace_members.c.user_id == user_id
    ))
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
        first_invite = await conn.scalar(insert(workspace_members).values(
            workspace_id=workspace_id, user_id=target, role=body.role
        ).on_conflict_do_nothing().returning(workspace_members.c.user_id))
        board_ids = sa.select(boards.c.id).where(boards.c.workspace_id == workspace_id)
        if first_invite:
            await conn.execute(insert(members).from_select(
                ["board_id", "user_id", "role"],
                board_ids.add_columns(sa.literal(target), sa.literal(body.role)),
            ).on_conflict_do_nothing())
        else:
            # A role change cannot resurrect a removed board membership or
            # overwrite an explicit board-level grant.
            await conn.execute(workspace_members.update().where(
                workspace_members.c.workspace_id == workspace_id,
                workspace_members.c.user_id == target,
            ).values(role=body.role))
            await conn.execute(members.update().where(
                members.c.user_id == target, members.c.inherited, members.c.board_id.in_(board_ids)
            ).values(role=body.role))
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
    async with engine.begin() as conn:
        await authorize(board_id, user_id, EDIT, transaction=conn)
        await conn.execute(boards.update().where(boards.c.id == board_id).values(name=body.name, updated_at=sa.func.now()))
        return (await conn.execute(board_query.where(
            boards.c.id == board_id, members.c.user_id == user_id
        ))).mappings().one()


@router.delete("/api/boards/{board_id}")
async def delete_board(board_id: str, user_id: UserID):
    async with engine.begin() as conn:
        permission = sa.exists().where(
            members.c.board_id == boards.c.id, members.c.user_id == user_id, members.c.role == "owner"
        )
        deleted = await conn.scalar(boards.delete().where(
            boards.c.id == board_id, permission
        ).returning(boards.c.id))
        if not deleted:
            raise HTTPException(403, "Only the board owner can delete a board")
    return {"ok": True}


@router.get("/api/boards/{board_id}/members")
async def board_users(board_id: str, user_id: UserID):
    await authorize(board_id, user_id)
    async with engine.connect() as conn:
        rows = (await conn.execute(member_list(members).where(members.c.board_id == board_id))).mappings().all()
    return {"members": rows}


@router.patch("/api/boards/{board_id}/members/{target}")
async def set_role(board_id: str, target: str, body: Role, user_id: UserID):
    async with engine.begin() as conn:
        await authorize(board_id, user_id, OWNER, transaction=conn)
        res = await conn.execute(members.update().where(
            members.c.board_id == board_id, members.c.user_id == target, members.c.role != "owner"
        ).values(role=body.role, inherited=False))
        if not res.rowcount:
            raise HTTPException(404, "No editable membership found")
    return {"ok": True}


@router.delete("/api/boards/{board_id}/members/{target}")
async def remove_member(board_id: str, target: str, user_id: UserID):
    async with engine.begin() as conn:
        await authorize(board_id, user_id, OWNER, transaction=conn)
        if target == user_id:
            raise HTTPException(400, "Cannot remove board owner")
        await conn.execute(members.delete().where(
            members.c.board_id == board_id, members.c.user_id == target, members.c.role != "owner"
        ))
    return {"ok": True}


def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()


def invite_token(board_id, role, share_id):
    # Separate signing context from login tokens. A new random row ID
    # gives a fresh capability after revocation. Store only its hash.
    message = f"mirro:board-invite:v1:{board_id}:{role}:{share_id}".encode()
    return hmac.new(os.environ["JWT_SECRET"].encode(), message, hashlib.sha256).hexdigest()


def reusable_token(row):
    token = invite_token(row.board_id, row.role, row.id)
    # Older random links remain redeemable but cannot be reconstructed.
    return token if hmac.compare_digest(row.token_hash, digest(token)) else None


async def lock_shares(conn, board_id, user_id):
    await authorize(board_id, user_id, OWNER, transaction=conn)
    # FOR NO KEY UPDATE serializes creation/revocation across API replicas
    # without blocking the KEY SHARE locks taken by joins.
    await conn.execute(sa.select(boards.c.id).where(boards.c.id == board_id).with_for_update(key_share=True))


@router.post("/api/boards/{board_id}/shares")
async def share(board_id: str, body: ShareRequest, user_id: UserID):
    async with engine.begin() as conn:
        await lock_shares(conn, board_id, user_id)
        rows = await conn.execute(sa.select(shares).where(
            shares.c.board_id == board_id, shares.c.role == body.role,
        ).order_by(shares.c.created_at.desc()))
        for row in rows:
            if body.existing_id is not None and row.id != body.existing_id:
                continue
            if token := reusable_token(row):
                return {"token": token, "id": row.id, "created_at": row.created_at}
        if body.existing_id is not None:
            raise HTTPException(409, "This link is no longer available. Check the current links.")
        share_id = uuid()
        token = invite_token(board_id, body.role, share_id)
        created = await conn.scalar(shares.insert().values(
            id=share_id, board_id=board_id, token_hash=digest(token), role=body.role
        ).returning(shares.c.created_at))
    return {"token": token, "id": share_id, "created_at": created}


@router.get("/api/boards/{board_id}/shares")
async def list_shares(board_id: str, user_id: UserID):
    await authorize(board_id, user_id, OWNER)
    async with engine.connect() as conn:
        rows = await conn.execute(sa.select(shares).where(
            shares.c.board_id == board_id
        ).order_by(shares.c.created_at.desc()))
    return {"shares": [
        {"id": row.id, "role": row.role, "created_at": row.created_at, "reusable": bool(reusable_token(row))}
        for row in rows
    ]}


@router.delete("/api/boards/{board_id}/shares/{share_id}")
async def revoke(board_id: str, share_id: str, user_id: UserID):
    async with engine.begin() as conn:
        await lock_shares(conn, board_id, user_id)
        await conn.execute(shares.delete().where(shares.c.board_id == board_id, shares.c.id == share_id))
    return {"ok": True}


@router.post("/api/join")
async def redeem(body: Join, user_id: UserID):
    async with engine.begin() as conn:
        # Match the parent-before-child locking order used by board deletion.
        token_hash = digest(body.token)
        await conn.execute(sa.select(boards.c.id).join(shares).where(
            shares.c.token_hash == token_hash
        ).with_for_update(of=boards, key_share=True, read=True))
        link = (await conn.execute(sa.select(shares).where(
            shares.c.token_hash == token_hash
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
    # This is on the hot path for every socket revalidation and document write.
    async with engine.connect() as conn:
        row = (await conn.execute(sa.select(members.c.role, users.c.name).join(users).where(
            members.c.board_id == board_id, members.c.user_id == user_id
        ))).first()
    if row is None:
        raise HTTPException(403, "Board access denied")
    return {"role": row.role, "user": {"id": user_id, "name": row.name}}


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
