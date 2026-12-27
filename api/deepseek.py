"""DeepSeek Flash only. Monetary arithmetic uses integer billionths of a US dollar."""
import json
import os
import re
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation

import httpx
import sqlalchemy as sa
from pydantic import BaseModel, Field

from db import engine, jobs, usage, uuid

BASE = "https://api.deepseek.com"
MODEL = "deepseek-flash"
MAX_OUTPUT = {"cluster": 1700, "diagram": 1900, "summary": 1100, "critique": 1350}
DOLLAR = 1_000_000_000
MAX_INPUT_BYTES = 240_000
MAX_OUTPUT_BYTES = 64_000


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
    try:
        data = response.json()
        for item in data.get("balance_infos", []):
            if item.get("currency") == "USD" and data.get("is_available") is True:
                available = Decimal(str(item["total_balance"]))
                if available.is_finite() and available >= 0:
                    return available
    except (ValueError, InvalidOperation, KeyError, TypeError, AttributeError):
        pass
    raise Problem("DeepSeek USD balance unavailable.")


def spending_limits():
    def amount(name):
        raw = os.getenv(name, "").strip()
        # Plain USD amounts with at most the ledger's nine fractional digits.
        if not re.fullmatch(r"[0-9]+(?:\.[0-9]{1,9})?", raw) or Decimal(raw) <= 0:
            raise Problem("DeepSeek spending limits are missing or invalid.")
        return Decimal(raw)

    return amount("DEEPSEEK_BUDGET_USD"), amount("DEEPSEEK_RESERVE_USD")


async def reserve(job_id, kind, ceiling, available, limits, settled_before=None):
    cap, floor = limits
    if ceiling <= 0:
        raise Problem("Inference budget disabled.")
    async with engine.begin() as conn:
        # One lock per database, shared across workers and retry attempts.
        await conn.execute(sa.text("SELECT pg_advisory_xact_lock(56007126)"))
        # A timeout cannot prove the provider did not charge us. Only an
        # explicit rate-limit rejection can be resubmitted, once.
        prior = (await conn.execute(sa.select(usage.c.http_status).where(
            usage.c.job_id == job_id
        ).limit(2))).scalars().all()
        if prior and prior != [429]:
            raise Problem("This job already reserved a provider call. No duplicate request was sent.")
        spent, pending = (await conn.execute(sa.select(
            sa.func.sum(sa.func.coalesce(usage.c.peak_nusd, usage.c.reserved_nusd)),
            sa.func.sum(usage.c.reserved_nusd).filter(usage.c.peak_nusd.is_(None)),
        ))).one()
        if (spent or 0) + ceiling > cap * DOLLAR:
            raise Problem("Mirro's aggregate DeepSeek budget has been reached.")
        # Settlements during the balance request may already have left the
        # pending set but not yet have been reflected in the returned balance.
        settled = (spent or 0) - (pending or 0)
        concurrent = max(0, settled - settled_before) if settled_before is not None else 0
        if (available - floor) * DOLLAR < (pending or 0) + concurrent + ceiling:
            raise Problem("This request would use the reserved DeepSeek balance.")
        rid = uuid()
        await conn.execute(usage.insert().values(
            id=rid, job_id=job_id, kind=kind, reserved_nusd=ceiling, balance_before=available
        ))
        return rid


async def record(rid, result, status, when, content=None):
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
        job_id = await conn.scalar(usage.update().where(
            usage.c.id == rid, usage.c.peak_nusd.is_(None)
        ).values(**values).returning(usage.c.job_id))
        if job_id and content is not None:
            # Preserve completed inference across a process exit between
            # billing and mutation preparation. Never cache the provider envelope.
            await conn.execute(jobs.update().where(
                jobs.c.id == job_id, jobs.c.status == "generating"
            ).values(request=jobs.c.request.concat({"provider_output": content})))


async def complete(job_id, kind, messages):
    key = os.getenv("DEEPSEEK_API_KEY")
    if not key:
        raise Problem("DeepSeek is not configured on the worker.")
    limits = spending_limits()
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
        async with engine.connect() as conn:
            settled = await conn.scalar(sa.select(sa.func.sum(usage.c.peak_nusd))) or 0
        available = await balance(client)
        rid = await reserve(job_id, kind, ceiling, available, limits, settled)
        when = datetime.now(timezone.utc)
        try:
            response = await client.post("/chat/completions", json=body)
        except httpx.HTTPError:
            raise Problem("Could not confirm the model response. The call will not be repeated.") from None
        status = response.status_code
        if status != 200:
            await record(rid, None, status, when)
            if status == 429:
                response.raise_for_status()
            raise Problem(f"DeepSeek returned HTTP {status}. The call will not be repeated.")
        try:
            data = response.json()
            choice = data["choices"][0]
            content = choice["message"]["content"]
        except (ValueError, IndexError, TypeError, KeyError):
            await record(rid, None, status, when)
            raise Problem("The model returned an invalid response.") from None
        if (choice.get("finish_reason") == "length" or not isinstance(content, str)
                or len(content.encode()) > MAX_OUTPUT_BYTES or "\x00" in content):
            await record(rid, data.get("usage"), status, when)
            raise Problem("Output exceeded its token limit. Ask for a smaller result.")
        await record(rid, data.get("usage"), status, when, content)
        return content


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
