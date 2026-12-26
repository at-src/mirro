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


def test_concurrent_budget_claims(monkeypatch):
    if not os.getenv("DATABASE_URL", "").endswith("_test"):
        pytest.skip("requires isolated test database")
    monkeypatch.setenv("JWT_SECRET","a"*32)
    monkeypatch.setenv("INTERNAL_SECRET","test-internal")
    # A separate table avoids disturbing usage rows in the main ledger.
    ledger=usage.to_metadata(sa.MetaData(), name="spend_test_"+uuid().replace("-",""))
    monkeypatch.setattr(deepseek,"usage",ledger)
    monkeypatch.setenv("DEEPSEEK_BUDGET_USD", "100")
    async def exercise():
        async with engine.begin() as conn:
            await conn.run_sync(ledger.create)
        async def claim(available="1.30"):
            return await deepseek.reserve(uuid(),"summary",160_000_000,Decimal(available))
        try:
            with pytest.raises(deepseek.Problem, match="reserved"):
                await claim("0.95")
            results=await asyncio.gather(claim(),claim(),return_exceptions=True)
            winners=[x for x in results if isinstance(x,str)]
            assert len(winners)==1 and sum(isinstance(x,deepseek.Problem) for x in results)==1
            await deepseek.record(winners[0],None,503,datetime.now(timezone.utc))
            with pytest.raises(deepseek.Problem, match="budget"):
                await claim()
            await deepseek.record(winners[0],{"prompt_tokens":100,"completion_tokens":20},200,datetime.now(timezone.utc))
            assert await claim()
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
        for _ in range(27):
            await facilitation.quota(uuid())
        with pytest.raises(HTTPException) as global_limit:
            await facilitation.quota(uuid())
        assert global_limit.value.status_code == 429
    with TestClient(app) as client:
        client.portal.call(check)
