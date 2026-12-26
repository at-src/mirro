"""Mirro's public HTTP application and private socket access check."""
from contextlib import asynccontextmanager

import sqlalchemy as sa
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

import accounts
import bridge
import discussions
import facilitation
from db import engine, initialize
from security import require_config


@asynccontextmanager
async def lifespan(app):
    require_config()
    await initialize()
    if bridge.client.is_closed:
        bridge.client = bridge.make_client()
    try:
        yield
    finally:
        await facilitation.queue.aclose()
        await bridge.client.aclose()
        await engine.dispose()


app = FastAPI(title="Mirro", lifespan=lifespan)
app.include_router(accounts.router)
app.include_router(bridge.router)
app.include_router(discussions.router)
app.include_router(facilitation.router)


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, exc: RequestValidationError):
    err = exc.errors()[0]
    name = str((err.get("loc") or ["body"])[-1]).replace("_", " ").capitalize()
    return JSONResponse({"detail": f"{name}: {err['msg']}"}, status_code=422)


@app.get("/api/health")
async def health():
    async with engine.connect() as conn:
        await conn.execute(sa.text("SELECT 1"))
    return {"ok": True}
