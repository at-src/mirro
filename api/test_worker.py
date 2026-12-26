"""Pure layout tests and an optional live Redis/Postgres integration test.

The integration uses test doubles only for the external model and realtime endpoint.
"""
import os
import uuid

import pytest
import sqlalchemy as sa
from fastapi.testclient import TestClient

import facilitation
import worker
from main import app
from plans import Clusters, Critique, Diagram, Problem, Summary, generate, mutations


@pytest.mark.asyncio
@pytest.mark.parametrize("action", [r"bad\u0000text", "   "])
async def test_invalid_summary_actions_are_rejected_before_persistence(action):
    cached = '{"overview":"Plan","actions":["' + action + '"]}'
    with pytest.raises(Problem, match="invalid structured content"):
        await generate({"kind":"summary", "provider_output":cached}, [])


def test_diagram_layout_with_feedback():
    output = Diagram.model_validate({
        "nodes": [{"label": x, "shape": "rect"} for x in ("API", "Database", "Cache")],
        "edges": [
            {"source": 0, "target": 1}, {"source": 0, "target": 2},
            {"source": 2, "target": 0},
        ],
    })
    changes, _ = mutations(output, [], {"x": 20, "y": 10})
    items = changes["create"]
    assert items[0]["x"] < items[1]["x"]
    assert items[1]["y"] != items[2]["y"]
    assert items[-1]["to"] == items[0]["id"]


def test_cluster_requires_unique_coverage():
    duplicate = Clusters.model_validate({"themes": [{"title": "Ideas", "notes": [0, 0]}]})
    with pytest.raises(Problem, match="exactly once"):
        mutations(duplicate, [{}, {}], {"x": 0, "y": 0})


def test_async_facilitator(monkeypatch, tmp_path):
    if not (os.getenv("DATABASE_URL", "").endswith("_test") and os.getenv("REDIS_URL")):
        pytest.skip("set test database ending in _test and REDIS_URL")
    monkeypatch.setenv("DEEPSEEK_API_KEY", "test-no-network")
    monkeypatch.setenv("JWT_SECRET", "a" * 32)
    monkeypatch.setenv("INTERNAL_SECRET", "test-internal")
    monkeypatch.setenv("ENABLE_EVAL", "true")
    monkeypatch.setattr(worker, "HEARTBEAT", tmp_path / "heartbeat")
    stream = f"mirro:test:{uuid.uuid4()}"
    for module in (worker, facilitation):
        monkeypatch.setattr(module, "STREAM", stream)

    note = dict(type="sticky", id="a", text="one", w=100, h=100, x=50, y=50)
    applied = {}

    async def realtime(board, endpoint, body=None, method="GET"):
        if endpoint == "objects":
            return {"objects": [note]}
        if endpoint == "state":
            return {"generation": 1}
        assert endpoint == "ai"
        key = body["job_id"]
        assert key not in applied
        applied[key] = body
        return {"operation_id": key}

    async def model(request, inputs):
        return {
            "diagram": Diagram(nodes=[{"label": "A", "shape": "rect"}, {"label": "B", "shape": "ellipse"}], edges=[{"source": 0, "target": 1}]),
            "summary": Summary(overview="Overview", actions=["Review"]),
            "cluster": Clusters(themes=[{"title": "Performance", "notes": [0]}]),
            "critique": Critique(suggestions=[{"item": 0, "comment": "Add cache"}]),
        }[request["kind"]]

    async def consume(crash=False):
        entry = await worker.queue.xreadgroup(worker.GROUP, worker.consumer, {stream: ">"}, count=1)
        message_id, fields = entry[0][1][0]
        if crash:
            # An interrupted process already claimed the job but never acknowledged.
            claimed = await worker.claim(fields["id"])
            assert claimed.attempts == 1
            async with worker.engine.begin() as conn:
                await conn.execute(worker.jobs.update().where(
                    worker.jobs.c.id == fields["id"]
                ).values(updated_at=sa.func.now() - sa.text("interval '121 seconds'")))
            await worker.queue.xclaim(stream, worker.GROUP, "dead-worker", 0, [message_id], idle=121000)
            await worker.recover()
        else:
            await worker.process(message_id, fields)
        await worker.process(message_id, fields)  # Verify duplicate deliveries are harmless.
        assert await worker.queue.xlen(stream) == 0

    monkeypatch.setattr(worker, "generate", model)
    monkeypatch.setattr(worker, "realtime", realtime)
    monkeypatch.setattr(facilitation, "realtime", realtime)
    with TestClient(app) as c:
        c.portal.call(worker.ensure_group)
        session = c.post("/api/eval/session").json()
        stale = worker.stale
        monkeypatch.setattr(worker,"stale",lambda n: stale(n) & (worker.jobs.c.board_id == session["board_id"]))
        base = "/api/boards/" + session["board_id"]
        headers = {"Authorization": "Bearer " + session["owner_token"]}
        for kind in ("diagram", "cluster", "summary", "critique"):
            job = c.post(base + "/jobs", headers=headers, json={
                "kind": kind, "prompt": "Prompt", "object_ids": ["a"],
            }).json()
            assert job["status"] == "queued"
            c.portal.call(consume, kind == "diagram")
            job = c.get(base + "/jobs/" + job["id"], headers=headers).json()
            assert job["status"] == "completed", job
        assert len(applied) == 3
        comments = c.get(base + "/comments", headers=headers).json()["comments"]
        assert len(comments) == 1 and comments[0]["ai"]
        c.portal.call(worker.queue.delete, stream)
