"""Postgres schema owned by the application API. Only realtime writes CRDT state."""
import os
from uuid import uuid4

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import create_async_engine


def uuid():
    return str(uuid4())


def pk():
    return sa.Column("id", sa.Text, primary_key=True, default=uuid)


def link(name, table, **kw):
    return sa.Column(name, sa.Text, sa.ForeignKey(f"{table}.id", ondelete="CASCADE"), nullable=False, **kw)


def timestamp(name="created_at"):
    return sa.Column(name, sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now())


def string(name, **kw):
    return sa.Column(name, sa.Text, nullable=False, **kw)


def role():
    return sa.Column("role", sa.Text, sa.CheckConstraint("role IN ('owner','editor','commenter','viewer')"), nullable=False)


schema = sa.MetaData()
users = sa.Table(
    "users", schema, pk(), string("name"), string("email", unique=True),
    sa.Column("password_hash", sa.Text), timestamp(),
)
workspaces = sa.Table(
    "workspaces", schema, pk(), string("name"), link("owner_id", "users", index=True), timestamp(),
)
workspace_members = sa.Table(
    "workspace_members", schema, link("workspace_id", "workspaces", primary_key=True),
    link("user_id", "users", primary_key=True, index=True), role(),
)
boards = sa.Table(
    "boards", schema, pk(), string("name"), link("workspace_id", "workspaces", index=True),
    timestamp(), timestamp("updated_at"),
)
members = sa.Table(
    "board_members", schema, link("board_id", "boards", primary_key=True),
    link("user_id", "users", primary_key=True, index=True), role(),
    sa.Column("inherited", sa.Boolean, nullable=False, server_default=sa.true()),
)
shares = sa.Table(
    "board_shares", schema, pk(), link("board_id", "boards", index=True),
    string("token_hash", unique=True), role(), timestamp(),
)
comments = sa.Table(
    "comments", schema, pk(), link("board_id", "boards"), string("object_id"),
    link("user_id", "users"), string("text"), sa.Column("parent_id", sa.Text, sa.ForeignKey("comments.id", ondelete="CASCADE")),
    sa.Column("ai", sa.Boolean, nullable=False, server_default=sa.false()), timestamp(),
    sa.Index("comments_board_time", "board_id", "created_at"),
)
notifications = sa.Table(
    "notifications", schema, pk(), link("user_id", "users"), link("comment_id", "comments"),
    string("kind"), sa.Column("read", sa.Boolean, nullable=False, server_default=sa.false()),
    timestamp(), sa.Index("notifications_recipient_time", "user_id", "created_at"),
)
# PostgreSQL does not index referencing foreign keys automatically. These
# prevent full inbox/thread scans for every cascaded comment deletion.
cleanup_indexes = (
    sa.Index("comments_by_parent", comments.c.parent_id),
    sa.Index("notifications_by_comment", notifications.c.comment_id),
)
jobs = sa.Table(
    "ai_jobs", schema, pk(), link("board_id", "boards"), link("user_id", "users"),
    string("kind"), string("status", default="queued"),
    sa.Column("progress", sa.Integer, nullable=False, default=0),
    sa.Column("request", JSONB, nullable=False), sa.Column("result", JSONB),
    sa.Column("error", sa.Text), sa.Column("attempts", sa.Integer, nullable=False, default=0),
    timestamp(), timestamp("updated_at"),
    sa.Index("job_queue", "status", "updated_at"), sa.Index("job_board", "board_id", "created_at"),
)

# Never cascade-delete spend when a board or user is removed.
usage = sa.Table(
    "deepseek_usage", schema, pk(), string("job_id"), string("kind"),
    sa.Column("reserved_nusd", sa.BigInteger, nullable=False),
    sa.Column("estimate_nusd", sa.BigInteger), sa.Column("peak_nusd", sa.BigInteger),
    sa.Column("input_tokens", sa.Integer), sa.Column("cached_tokens", sa.Integer),
    sa.Column("output_tokens", sa.Integer), sa.Column("balance_before", sa.Numeric(16, 9)),
    sa.Column("http_status", sa.Integer), timestamp(),
)

database_url = os.environ.get("DATABASE_URL", "postgresql://localhost/mirro")
engine = create_async_engine(
    database_url.replace("postgresql://", "postgresql+asyncpg://", 1),
    pool_pre_ping=True, pool_use_lifo=True, pool_size=10, max_overflow=15,
)


async def initialize():
    # Serialize first startup of worker + API, including concurrent replicas.
    async with engine.begin() as conn:
        await conn.execute(sa.text("SELECT pg_advisory_xact_lock(56007124)"))
        await conn.run_sync(schema.create_all)
        # create_all skips existing tables, including their newly added indexes.
        for index in cleanup_indexes:
            await conn.execute(sa.schema.CreateIndex(index, if_not_exists=True))
