"""Exercise the paid-call fence without any network access to a provider."""
import asyncio
from datetime import datetime, timezone
from decimal import Decimal
import os

import pytest
import sqlalchemy as sa
from fastapi import HTTPException
from fastapi.testclient import TestClient

import deepseek
import facilitation
from db import engine, usage, uuid
from main import app


def test_peak_and_offpeak_rates():
    cost = deepseek.peak_cost(1000, 100, 500)
    assert cost == 273000
    assert deepseek.estimate(cost, datetime(2026, 12, 25, 6, tzinfo=timezone.utc)) == cost
    assert deepseek.estimate(cost, datetime(2026, 12, 26, 6, tzinfo=timezone.utc)) == cost // 2


@pytest.mark.asyncio
@pytest.mark.parametrize("setting", ["DEEPSEEK_BUDGET_USD", "DEEPSEEK_RESERVE_USD"])
@pytest.mark.parametrize("value", [None, "", " ", "0", "-1", "NaN", "Infinity", "invalid", "1e999", "0.0000000001"])
async def test_invalid_limits_block_before_provider_access(monkeypatch, setting, value):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "test-provider")
    monkeypatch.setenv("DEEPSEEK_BUDGET_USD", "1")
    monkeypatch.setenv("DEEPSEEK_RESERVE_USD", "2")
    if value is None:
        monkeypatch.delenv(setting)
    else:
        monkeypatch.setenv(setting, value)
    monkeypatch.setattr(deepseek.httpx, "AsyncClient", lambda **kwargs: pytest.fail("provider contacted"))
    with pytest.raises(deepseek.Problem, match="spending limits"):
        await deepseek.complete(uuid(), "summary", [])


def test_concurrent_budget_claims(monkeypatch):
    if not os.getenv("DATABASE_URL", "").endswith("_test"):
        pytest.skip("requires isolated test database")
    monkeypatch.setenv("JWT_SECRET","a"*32)
    monkeypatch.setenv("INTERNAL_SECRET","test-internal")
    # A separate table avoids disturbing usage rows in the main ledger.
    ledger=usage.to_metadata(sa.MetaData(), name="spend_test_"+uuid().replace("-",""))
    monkeypatch.setattr(deepseek,"usage",ledger)
    monkeypatch.setenv("DEEPSEEK_BUDGET_USD", "1.00")
    monkeypatch.setenv("DEEPSEEK_RESERVE_USD", "0.50")
    limits = deepseek.spending_limits()
    async def exercise():
        async with engine.begin() as conn:
            await conn.run_sync(ledger.create)
        async def claim(available="3.00"):
            return await deepseek.reserve(uuid(),"summary",600_000_000,Decimal(available),limits)
        try:
            with pytest.raises(deepseek.Problem, match="reserved"):
                await claim("1.099999999")
            results=await asyncio.gather(claim(),claim(),return_exceptions=True)
            winners=[x for x in results if isinstance(x,str)]
            assert len(winners)==1 and sum(isinstance(x,deepseek.Problem) for x in results)==1
            await deepseek.record(winners[0],None,503,datetime.now(timezone.utc))
            with pytest.raises(deepseek.Problem, match="budget"):
                await claim()
            await deepseek.record(winners[0],{"prompt_tokens":100,"completion_tokens":20},200,datetime.now(timezone.utc))
            assert await claim("1.10")
        finally:
            async with engine.begin() as conn:
                await conn.run_sync(ledger.drop)
    with TestClient(app) as client:
        client.portal.call(exercise)


def test_rate_limit(monkeypatch):
    if not os.getenv("DATABASE_URL","").endswith("_test") or not os.getenv("REDIS_URL"):
        pytest.skip("requires isolated test services")
    monkeypatch.setenv("JWT_SECRET","a"*32)
    monkeypatch.setenv("INTERNAL_SECRET","test-internal")
    # Each run has its own synthetic minute, so quick retries stay independent.
    from types import SimpleNamespace
    minute = int(uuid().replace("-", "")[:12], 16)
    monkeypatch.setattr(facilitation,"time",SimpleNamespace(time=lambda:minute*60))
    async def check():
        user = uuid()
        for _ in range(12):
            await facilitation.quota(user)
        with pytest.raises(HTTPException) as caught:
            await facilitation.quota(user)
        assert caught.value.status_code == 429
        # Per-user rejections must not drain everyone else's allowance.
        for _ in range(28):
            await facilitation.quota(uuid())
        with pytest.raises(HTTPException) as global_limit:
            await facilitation.quota(uuid())
        assert global_limit.value.status_code == 429
    with TestClient(app) as client:
        client.portal.call(check)


def test_duplicate_billing_and_stale_balance(monkeypatch):
    if not os.getenv("DATABASE_URL", "").endswith("_test"):
        pytest.skip("requires isolated test database")
    monkeypatch.setenv("JWT_SECRET", "a"*32)
    monkeypatch.setenv("INTERNAL_SECRET", "test-internal")
    ledger = usage.to_metadata(sa.MetaData(), name="spend_test_"+uuid().replace("-",""))
    monkeypatch.setattr(deepseek,"usage",ledger)
    monkeypatch.setenv("DEEPSEEK_BUDGET_USD","1")
    monkeypatch.setenv("DEEPSEEK_RESERVE_USD","0.50")
    limits = deepseek.spending_limits()
    now = datetime.now(timezone.utc)
    async def check():
        async with engine.begin() as conn:
            await conn.run_sync(ledger.create)
        try:
            async def reserve(job_id):
                return await deepseek.reserve(job_id,"summary",1_000_000,Decimal("1.30"),limits)
            job_id = uuid()
            attempts = await asyncio.gather(reserve(job_id),reserve(job_id),return_exceptions=True)
            ids = [value for value in attempts if isinstance(value,str)]
            assert len(ids)==1
            assert sum(isinstance(value,deepseek.Problem) for value in attempts)==1
            # Neither an interrupted call nor an explicit rejection with ambiguous
            # usage can become a second charge for the same logical job.
            with pytest.raises(deepseek.Problem,match="duplicate"):
                await reserve(job_id)
            await deepseek.record(ids[0],{"prompt_tokens":100,"completion_tokens":20},200,now)
            await deepseek.record(ids[0],{"prompt_tokens":0,"completion_tokens":0},200,now)
            async with engine.connect() as conn:
                assert await conn.scalar(sa.select(ledger.c.peak_nusd))==54_000
            with pytest.raises(deepseek.Problem,match="reserved"):
                await deepseek.reserve(uuid(),"summary",1_000_000,Decimal("0.501"),limits,settled_before=0)
            rejected = uuid()
            await deepseek.record(await reserve(rejected),None,429,now)
            assert await reserve(rejected)
            with pytest.raises(deepseek.Problem,match="duplicate"):
                await reserve(rejected)
        finally:
            async with engine.begin() as conn:
                await conn.run_sync(ledger.drop)
    with TestClient(app) as client:
        client.portal.call(check)
