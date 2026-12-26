"""DeepSeek Flash only. Monetary arithmetic uses integer billionths of a US dollar."""
import json
import os
from datetime import datetime, timezone
from decimal import Decimal

import httpx
import sqlalchemy as sa
from pydantic import BaseModel, Field

from db import engine, usage, uuid

BASE = "https://api.deepseek.com"
MODEL = "deepseek-flash"
MAX_OUTPUT = {"cluster": 1700, "diagram": 1900, "summary": 1100, "critique": 1350}
DOLLAR = 1_000_000_000
RESERVE = Decimal("0.80")
MAX_SPEND = Decimal("0.30")
MAX_INPUT_BYTES = 240_000


class Problem(ValueError):
    """Safe to show to a user. Never pass raw provider errors into this class."""


class Tokens(BaseModel):
    prompt_tokens: int = Field(ge=0)
    completion_tokens: int = Field(ge=0)
    prompt_cache_hit_tokens: int = Field(default=0, ge=0)


def peak_cost(prompt, output, cached=0):
    # https://api-docs.deepseek.com/quick_start/pricing
    return (prompt - cached) * 300 + cached * 6 + output * 1200


def estimate(cost, at):
    # Peak rates on weekdays, excluding Chinese public holidays.
    # Treat weekday holidays as peak if unknown. Budget always uses peak.
    peak = at.weekday() < 5 and (1 <= at.hour < 4 or 6 <= at.hour < 10)
    return cost if peak else cost // 2


async def balance(client):
    response = await client.get("/user/balance")
    if response.status_code != 200:
        raise Problem("Unable to confirm the DeepSeek balance. Check billing and credentials.")
    data = response.json()
    for item in data.get("balance_infos", []):
        if item.get("currency") == "USD" and data.get("is_available"):
            return Decimal(item["total_balance"])
    raise Problem("DeepSeek USD balance unavailable.")


async def reserve(job_id, kind, ceiling, available):
    cap = min(MAX_SPEND, Decimal(os.getenv("DEEPSEEK_BUDGET_USD", "0.30")))
    if not cap.is_finite() or cap <= 0:
        raise Problem("Inference budget disabled.")
    async with engine.begin() as conn:
        # One lock per database, shared across workers and retry attempts.
        await conn.execute(sa.text("SELECT pg_advisory_xact_lock(56007126)"))
        spent, pending = (await conn.execute(sa.select(
            sa.func.sum(sa.func.coalesce(usage.c.peak_nusd, usage.c.reserved_nusd)),
            sa.func.sum(usage.c.reserved_nusd).filter(usage.c.peak_nusd.is_(None)),
        ))).one()
        if (spent or 0) + ceiling > cap * DOLLAR:
            raise Problem("Mirro's aggregate DeepSeek budget has been reached.")
        if (available - RESERVE) * DOLLAR < (pending or 0) + ceiling:
            raise Problem("This request would use the reserved DeepSeek balance.")
        rid = uuid()
        await conn.execute(usage.insert().values(
            id=rid, job_id=job_id, kind=kind, reserved_nusd=ceiling, balance_before=available
        ))
        return rid


async def record(rid, result, status, when):
    values = {"http_status": status}
    if result:
        tokens = Tokens.model_validate(result)
        cached = min(tokens.prompt_cache_hit_tokens, tokens.prompt_tokens)
        peak = peak_cost(tokens.prompt_tokens, tokens.completion_tokens, cached)
        values.update(input_tokens=tokens.prompt_tokens, cached_tokens=cached,
                      output_tokens=tokens.completion_tokens, peak_nusd=peak,
                      estimate_nusd=estimate(peak, when))
    # Missing usage, lost connection or crash keeps the whole reservation charged.
    async with engine.begin() as conn:
        await conn.execute(usage.update().where(usage.c.id == rid).values(**values))


async def complete(job_id, kind, messages):
    key = os.getenv("DEEPSEEK_API_KEY")
    if not key:
        raise Problem("DeepSeek is not configured on the worker.")
    size = sum(len(m["content"].encode("utf-8")) for m in messages)
    if size > MAX_INPUT_BYTES:
        raise Problem("Board context is too large. Select fewer items or shorten the text.")
    limit = MAX_OUTPUT[kind]
    # Conservative one token per UTF-8 byte, plus chat framing allowance.
    ceiling = peak_cost(size + 2048, limit)
    body = dict(model=MODEL, messages=messages, thinking={"type":"disabled"},
                response_format={"type":"json_object"}, max_tokens=limit, stream=False)
    async with httpx.AsyncClient(base_url=BASE, timeout=55, trust_env=False,
                                 headers={"Authorization": f"Bearer {key}"}) as client:
        available = await balance(client)
        rid = await reserve(job_id, kind, ceiling, available)
        when = datetime.now(timezone.utc)
        response = await client.post("/chat/completions", json=body)
        status = response.status_code
        data = response.json() if status == 200 else {}
        await record(rid, data.get("usage"), status, when)
        if 400 <= status < 500 and status not in (408, 429):
            raise Problem(f"DeepSeek rejected this request (HTTP {status}).")
        response.raise_for_status()
        choice = data["choices"][0]
        if choice.get("finish_reason") == "length":
            raise Problem("Output exceeded its token limit. Ask for a smaller result.")
        return choice["message"]["content"]


async def report():
    async with engine.connect() as conn:
        rows = (await conn.execute(sa.select(usage).order_by(usage.c.created_at))).mappings().all()
        for row in rows:
            print(json.dumps({k:row[k] for k in (
                "kind","input_tokens","cached_tokens","output_tokens","estimate_nusd","peak_nusd","http_status"
            )}))
        held = sum(r["reserved_nusd"] for r in rows if r["peak_nusd"] is None)
        peak = sum(r["peak_nusd"] or 0 for r in rows)
        print("Estimated USD",sum(r["estimate_nusd"] or 0 for r in rows)/DOLLAR,
              "Unsettled USD",held/DOLLAR,"Budget charged USD",(peak+held)/DOLLAR)
    await engine.dispose()


if __name__ == "__main__":
    import asyncio
    asyncio.run(report())
