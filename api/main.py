"""Mirro's public HTTP application and private socket access check."""
from contextlib import AsyncExitStack, asynccontextmanager
import os

import sqlalchemy as sa
from fastapi import Depends, FastAPI, Request, Response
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
    async with AsyncExitStack() as stack:
        stack.push_async_callback(engine.dispose)
        if bridge.client.is_closed:
            bridge.client = bridge.make_client()
        stack.push_async_callback(bridge.client.aclose)
        stack.push_async_callback(facilitation.queue.aclose)
        app.state.auth_cache = facilitation.queue if os.getenv("REDIS_URL") else None
        await initialize()
        yield


async def request_defaults(request: Request, response: Response):
    # Avoid caching private board data, notifications and bearer credentials.
    response.headers["Cache-Control"] = "no-store"
    for part in request.path_params.values():
        bridge.segment(part)


app = FastAPI(title="Mirro", lifespan=lifespan, dependencies=[Depends(request_defaults)])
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
