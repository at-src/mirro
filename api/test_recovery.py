"""Fault injection against disposable PostgreSQL, Redis and local HTTP fixtures."""
import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from http.server import ThreadingHTTPServer
from uuid import uuid4

import pytest
import sqlalchemy as sa
from fastapi.testclient import TestClient
from redis.exceptions import ConnectionError as RedisOffline

import deepseek
import facilitation
import worker
from db import engine, jobs, members, usage
from main import app
from test_pipeline import ModelEndpoint


pytestmark = pytest.mark.skipif(
    not os.getenv("DATABASE_URL", "").endswith("_test") or not os.getenv("REDIS_URL"),
    reason="needs PostgreSQL *_test and disposable Redis",
)


class Fixture(ModelEndpoint):
    def log_message(self, *args):
        pass

    def do_POST(self):
        s = self.server
        if self.path == "/chat/completions":
            s.model_calls += 1
        if not self.path.startswith("/internal/"):
            return super().do_POST()
        path = self.path.split("/")[-1]
        if path == "state":
            result = {"generation": s.generation}
        elif path == "objects":
            # This endpoint is fetched again *after* the charge and model output
            # have committed but before the shared document receives any edit.
            if s.model_calls and not s.resume.is_set():
                s.blocked.set()
                if not s.resume.wait(30) or s.crashed:
                    return
            result = {"objects": [{"id":"n","type":"sticky","text":s.note,"x":1,"y":1,"w":100,"h":100}],
                      "generation":s.generation, "revision":1}
        elif path == "ai" and self.command == "GET":
            result = {"operations": [{"operation_id":job_id} for job_id in s.edits]}
        elif path == "ai":
            edit = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert edit["generation"] == s.generation
            assert edit["expected_revision"] == 1
            s.edits.append(edit["job_id"])
            result = {"operation_id":edit["job_id"]}
        else:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(result).encode())


@pytest.fixture
def isolated(monkeypatch, tmp_path):
    stream = f"mirro:test:{uuid4()}"
    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as http:
        http.blocked = threading.Event()
        http.resume = threading.Event()
        http.crashed = False
        http.model_calls, http.edits = 0, []
        http.generation, http.note = 1, "check cache"
        http.origin = f"http://127.0.0.1:{http.server_port}"
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        for module in worker, facilitation:
            monkeypatch.setattr(module, "STREAM", stream)
        monkeypatch.setattr(worker, "HEARTBEAT", tmp_path/"heartbeat")
        monkeypatch.setenv("ENABLE_EVAL", "true")
        monkeypatch.setenv("JWT_SECRET", "a"*32)
        monkeypatch.setenv("INTERNAL_SECRET", "test")
        monkeypatch.setenv("REALTIME_FALLBACK_URL", "")
        monkeypatch.setenv("DEEPSEEK_API_KEY", "test-provider")
        monkeypatch.setenv("DEEPSEEK_BUDGET_USD", "1")
        monkeypatch.setenv("DEEPSEEK_RESERVE_USD", "0.50")
        monkeypatch.setattr(deepseek, "BASE", http.origin)
        async def state(*_):
            return {"generation":1}
        monkeypatch.setattr(facilitation, "realtime", state)
        try:
            with TestClient(app) as client:
                http.call = client.portal.call
                http.call(worker.ensure_group)
                session = client.post("/api/eval/session").json()
                http.board_id = session["board_id"]
                # Never let this test's repair scan republish older test jobs.
                stale = worker.stale
                monkeypatch.setattr(worker, "stale", lambda n: stale(n) & (jobs.c.board_id == http.board_id))
                url = "/api/boards/"+session["board_id"]+"/jobs"
                auth = {"Authorization":"Bearer "+session["owner_token"]}
                http.client, http.url, http.auth = client, url, auth
                def submit():
                    resp = client.post(url, headers=auth, json={"kind":"summary"})
                    assert resp.is_success, resp.text
                    return resp.json()["id"]
                http.submit = submit
                try:
                    yield http
                finally:
                    http.call(worker.queue.delete, stream)
        finally:
            http.resume.set()
            http.shutdown()
            thread.join()


# Start the normal consumer in another Python process with its own pool and event loop.
# It can only reach the disposable DB, test stream and the two loopback HTTP endpoints.
CHILD = """
import asyncio, os
from pathlib import Path
import deepseek, worker, facilitation
deepseek.BASE = os.environ['REALTIME_URL']
worker.STREAM = facilitation.STREAM = os.environ['TEST_STREAM']
worker.HEARTBEAT = Path(os.environ['TEST_HEARTBEAT'])
stale = worker.stale
worker.stale = lambda n: stale(n) & (worker.jobs.c.board_id == os.environ['TEST_BOARD'])
asyncio.run(worker.main())
"""


def child(http):
    env = {k:os.environ[k] for k in (
        "PATH","SYSTEMROOT","WINDIR","TEMP","TMP","DATABASE_URL","REDIS_URL",
        "JWT_SECRET","INTERNAL_SECRET","DEEPSEEK_API_KEY",
        "DEEPSEEK_BUDGET_USD","DEEPSEEK_RESERVE_USD",
    ) if k in os.environ}
    env.update(REALTIME_URL=http.origin, TEST_STREAM=worker.STREAM, TEST_HEARTBEAT=str(worker.HEARTBEAT),
               TEST_BOARD=http.board_id)
    return subprocess.Popen([sys.executable,"-c",CHILD], cwd=Path(__file__).parent, env=env,
                            creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))


def stop_child(process):
    if process.poll() is None:
        process.kill()
    process.wait(timeout=10)


async def row(job_id):
    async with engine.connect() as conn:
        return (await conn.execute(sa.select(jobs).where(jobs.c.id == job_id))).mappings().one()


async def age(job_id, seconds):
    async with engine.begin() as conn:
        await conn.execute(jobs.update().where(jobs.c.id==job_id).values(updated_at=sa.func.now() -
            sa.func.make_interval(0,0,0,0,0,0,seconds)))


async def charges(job_id):
    async with engine.connect() as conn:
        return (await conn.execute(sa.select(usage.c.peak_nusd).where(usage.c.job_id == job_id))).scalars().all()


def test_worker_kill_and_reclaim(isolated):
    s = isolated
    job_id = s.submit()
    first = child(s)
    try:
        assert s.blocked.wait(50), first.poll()
        running = s.call(row, job_id)
        assert running.status == "generating"
        assert running.request["provider_output"]
        assert not s.edits
        s.call(worker.health)
    finally:
        stop_child(first)
        s.crashed = True
        s.resume.set()

    # Advance only the two lease clocks instead of delaying the test by two minutes.
    s.call(age, job_id, worker.LEASE+1)
    async def expire():
        pending = await worker.queue.xpending_range(worker.STREAM,worker.GROUP,"-","+",10)
        assert len(pending) == 1
        await worker.queue.xclaim(worker.STREAM,worker.GROUP,"dead",0,[pending[0]["message_id"]],
                                  idle=(worker.LEASE+1)*1000)
    s.call(expire)
    replacement = child(s)
    try:
        end = time.monotonic()+50
        while time.monotonic()<end and s.call(worker.queue.xlen,worker.STREAM):
            assert replacement.poll() is None
            time.sleep(.15)
        assert s.call(worker.queue.xlen,worker.STREAM)==0
        finished=s.call(row,job_id)
        assert finished.status=="completed", finished
        assert finished.attempts==2
        assert not {"provider_output","prepared"}.intersection(finished.request)
        assert s.edits == [job_id] and s.model_calls==1
        assert s.call(charges,job_id)==[deepseek.peak_cost(150,24,12)]
    finally:
        stop_child(replacement)


def test_failed_dispatch_cold_stream_and_timeout(isolated, monkeypatch):
    s = isolated
    async def unavailable(*args, **kwargs):
        raise RedisOffline()
    with monkeypatch.context() as outage:
        outage.setattr(facilitation.queue,"xadd",unavailable)
        job_id = s.submit()
    assert s.call(worker.queue.xlen,worker.STREAM)==0
    s.call(age,job_id,20)
    s.call(worker.recover)
    assert s.call(worker.queue.xlen,worker.STREAM)==1

    calls = []
    async def perform(job):
        calls.append(job.attempts)
        if job.attempts == 1:
            await asyncio.sleep(10)
        await worker.advance(job,"completed",100)
    monkeypatch.setattr(worker,"perform",perform)
    monkeypatch.setattr(worker,"ATTEMPT_TIMEOUT",0.25)
    async def duplicate():
        await worker.queue.xadd(worker.STREAM,{"id":job_id})
        entries = await worker.queue.xreadgroup(worker.GROUP,worker.consumer,{worker.STREAM:">"},count=2)
        await asyncio.gather(*(worker.process(*entry) for entry in entries[0][1]))
        retry = await worker.queue.xreadgroup(worker.GROUP,worker.consumer,{worker.STREAM:">"})
        await worker.process(*retry[0][1][0])
    s.call(duplicate)
    assert calls==[1,2]
    assert s.call(row,job_id).status=="completed"
    assert s.call(worker.queue.xlen,worker.STREAM)==0


def test_health_requires_heartbeat_and_group(isolated):
    call = isolated.call
    async def check():
        with pytest.raises(SystemExit, match="heartbeat"):
            await worker.health()
        worker.HEARTBEAT.touch()
        await worker.health()
        os.utime(worker.HEARTBEAT,(0,0))
        with pytest.raises(SystemExit, match="heartbeat"):
            await worker.health()
        worker.HEARTBEAT.touch()
        await worker.queue.delete(worker.STREAM)
        with pytest.raises(SystemExit,match="group"):
            await worker.health()
    call(check)


def test_submission_replay_and_conflict(isolated):
    s = isolated
    headers = {**s.auth, "Idempotency-Key": str(uuid4())}
    def submit(kind):
        return s.client.post(s.url,headers=headers,json={"kind":kind})
    original = submit("summary")
    assert original.is_success
    assert submit("summary").json() == original.json()
    assert submit("critique").status_code == 409
    assert s.call(worker.queue.xlen,worker.STREAM) == 1
    s.call(worker.advance,s.call(worker.claim,original.json()["id"]),"completed",100)
    assert submit("summary").json()["status"] == "completed"


def test_job_permission_rechecked_after_state_request(isolated, monkeypatch):
    s = isolated
    editor = s.call(_editor_id, s.board_id)
    import security
    auth = {"Authorization": "Bearer " + security.issue(editor)}

    async def downgrade(board, path):
        assert board == s.board_id and path == "state"
        async with engine.begin() as conn:
            await conn.execute(members.update().where(
                members.c.board_id == board, members.c.user_id == editor
            ).values(role="viewer"))
        return {"generation":1}

    monkeypatch.setattr(facilitation, "realtime", downgrade)
    response = s.client.post(s.url, headers=auth, json={"kind": "summary"})
    assert response.status_code == 403
    assert s.call(worker.queue.xlen, worker.STREAM) == 0


async def _editor_id(board):
    async with engine.connect() as conn:
        return await conn.scalar(sa.select(members.c.user_id).where(
            members.c.board_id == board, members.c.role == "editor"
        ))


def test_jobs_reject_nul_prompt_before_storage(isolated):
    s = isolated
    response = s.client.post(s.url, headers=s.auth, json={"kind":"diagram", "prompt":"a\x00b"})
    assert response.status_code == 422
    assert s.call(worker.queue.xlen, worker.STREAM) == 0


@pytest.mark.parametrize("interruption", ["lost-response", "crash"])
def test_last_attempt_reconciles_committed_edit(isolated, monkeypatch, interruption):
    s = isolated
    job_id = s.submit()
    first = s.call(worker.claim, job_id)
    inputs = [{"id":"n","type":"sticky","text":"hello","x":1,"y":1,"w":120,"h":120}]
    prepared = {"edits": {}, "result": {"summary":"Done"}}
    request = {**first.request, "prepared":prepared, "input_hash":worker.fingerprint(inputs)}
    s.call(lambda: worker.advance(first, "queued", 5, request=request))
    if interruption == "crash":
        second = s.call(worker.claim, job_id)
        s.call(worker.advance, second, "applying", 85)
        s.edits.append(job_id)
        s.call(age, job_id, worker.LEASE+1)

    async def remote(board, path, body=None, method="GET"):
        if path == "state":
            return {"generation":1}
        if path == "objects":
            return {"objects":inputs, "generation":1, "revision":1}
        assert path == "ai"
        if method == "POST":
            s.edits.append(job_id)
            raise TimeoutError("Replica committed, response never arrived")
        return {"operations":[{"operation_id":i} for i in s.edits]}

    monkeypatch.setattr(worker, "realtime", remote)
    async def consume():
        entries = await worker.queue.xreadgroup(worker.GROUP, worker.consumer, {worker.STREAM:">"})
        await worker.process(*entries[0][1][0])
    s.call(consume)
    finished = s.call(row, job_id)
    assert finished.status == "completed"
    assert finished.result == {"summary":"Done","operation_id":job_id}
    assert finished.attempts == 2
    assert s.edits == [job_id]
    assert s.call(worker.queue.xlen, worker.STREAM) == 0


@pytest.mark.parametrize("reason",["generation","changed","already applied"])
def test_stale_payload_recovery(isolated, monkeypatch, reason):
    s = isolated
    job_id = s.submit()
    original = s.call(worker.claim,job_id)
    initial = [{"id":"n","type":"sticky","text":"original","x":50,"y":60,"w":120,"h":120}]
    request = {**original.request, "input_hash":worker.fingerprint(initial)}
    if reason == "already applied":
        request["prepared"] = {"edits": {}, "result": {}}
    else:
        request["provider_output"] = '{"overview":"old","actions":["stale"]}'
    s.call(lambda:worker.advance(original,"generating",40,request=request))
    s.call(age,job_id,worker.LEASE+1)

    async def fake(board,path,*args):
        if path == "state":
            return {"generation":2 if reason=="generation" else 1}
        if path == "objects":
            return {"objects":[{**initial[0],"text":"edited"}]}
        if path == "ai" and not args:
            return {"operations":[{"operation_id":job_id}]}
        raise AssertionError("Stale edits dispatched")
    monkeypatch.setattr(worker,"realtime",fake)
    async def consume():
        entries=await worker.queue.xreadgroup(worker.GROUP,worker.consumer,{worker.STREAM:">"})
        await worker.process(*entries[0][1][0])
    s.call(consume)
    job = s.call(row,job_id)
    if reason == "already applied":
        assert job.status == "completed" and job.result["operation_id"] == job_id
    else:
        assert job.status == "failed"
        assert ("restored" if reason=="generation" else "changed") in job.error
    assert not {"provider_output","prepared"}.intersection(job.request)
    assert s.call(charges,job_id) == []
