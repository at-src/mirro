"""Cross-service tests with a real Node process and a loopback model/ASR stub."""
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import uuid4

import pytest
import sqlalchemy as sa
from fastapi.testclient import TestClient

from db import engine
import deepseek
import facilitation
import worker
from main import app

pytestmark = pytest.mark.skipif(
    os.getenv("MIRRO_TEST_REALTIME") != "1" or not os.getenv("DATABASE_URL", "").endswith("_test"),
    reason="requires a disposable local realtime service and *_test Postgres database",
)


class ModelEndpoint(BaseHTTPRequestHandler):
    def do_GET(self):
        self.do_POST()

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length",0)))
        if self.headers.get("Authorization") != "Bearer test-provider":
            return self.send_error(401)
        if self.path == "/user/balance":
            data = {"is_available":True, "balance_infos":[{"currency":"USD","total_balance":"1.30"}]}
        elif self.path == "/v1/audio/transcriptions":
            if not all(key in body for key in (b'voice.webm', b'whisper-large-v3-turbo', b'response_format')):
                return self.send_error(400)
            data = {"text": "Review cache policy"}
        elif self.path == "/chat/completions":
            request = json.loads(body)
            assert request["response_format"] == {"type":"json_object"}
            assert request["thinking"] == {"type":"disabled"}
            assert request["model"] == "deepseek-flash"
            kind = request["messages"][0]["content"].split(": ")[1].split(".")[0]
            assert request["max_tokens"] == deepseek.MAX_OUTPUT[kind]
            output = {
                "cluster": {"themes": [{"title": "Planning", "notes": [0, 1]}]},
                "diagram": {"nodes": [
                    {"label": "Client", "shape": "ellipse"},
                    {"label": "API", "shape": "rect"},
                ], "edges": [{"source": 0, "target": 1}]},
                "summary": {"overview": "Plan", "actions": ["Review"]},
                "critique": {"suggestions": [{"item": 0, "comment": "Consider retry limits"}]},
            }[kind]
            data = {"usage":{"prompt_tokens":150,"completion_tokens":24,"prompt_cache_hit_tokens":12},"choices": [{"message": {"content": json.dumps(output)}}]}
        else:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())


@pytest.fixture()
def server(monkeypatch):
    with ThreadingHTTPServer(("127.0.0.1", 0), ModelEndpoint) as http:
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        stream = f"mirro:test:{uuid4()}"
        for module in (worker, facilitation):
            monkeypatch.setattr(module, "STREAM", stream)
        base = f"http://127.0.0.1:{http.server_port}"
        monkeypatch.setattr(deepseek, "BASE", base)
        monkeypatch.setattr(facilitation, "PASCAL_BASE", base + "/v1")
        for key in ("DEEPSEEK", "PASCAL"):
            monkeypatch.setenv(key + "_API_KEY", "test-provider")
        monkeypatch.setenv("DEEPSEEK_BUDGET_USD", "1")
        monkeypatch.setenv("DEEPSEEK_RESERVE_USD", "0.50")
        monkeypatch.setenv("PASCAL_MODEL", "whisper-large-v3-turbo")
        monkeypatch.setenv("ENABLE_EVAL", "true")
        try:
            with TestClient(app) as api:
                api.portal.call(worker.ensure_group)
                yield api
                api.portal.call(worker.queue.delete, stream)
        finally:
            http.shutdown()
            thread.join()


async def consume():
    entry = await worker.queue.xreadgroup(worker.GROUP, worker.consumer, {worker.STREAM: ">"}, count=1)
    await worker.process(*entry[0][1][0])


def test_pipeline(server):
    session = server.post("/api/eval/session").json()
    base = "/api/boards/" + session["board_id"]
    owner = {"Authorization": "Bearer " + session["owner_token"]}
    editor = {"Authorization": "Bearer " + session["editor_token"]}
    viewer = {"Authorization": "Bearer " + session["viewer_token"]}

    def objects():
        return server.get(base + "/objects", headers=viewer).json()["objects"]

    for invalid in ([], {}, {"type": "wrong"}, {"x": "abc"}):
        assert server.post(base + "/objects", headers=owner, json=invalid).status_code == 422
    assert server.post(base + "/objects", headers=owner, content="{").status_code == 422
    assert server.post(base + "/transcribe", headers=owner, files={
        "file": ("voice.webm", b"example", "audio/webm"),
    }).json()["text"] == "Review cache policy"
    ids = []
    for x in (20, 310):
        obj = {"x": x, "y": 10, "w": 188, "h": 190, "type": "sticky", "text": str(x)}
        ids.append(server.post(base + "/objects", headers=editor, json=obj).json()["id"])
    before = sorted(objects(), key=lambda o: o["x"])
    for kind, count in (("diagram", 5), ("cluster", 3), ("summary", 4), ("critique", 2)):
        job = server.post(base + "/jobs", headers=owner, json={
            "kind": kind, "object_ids": ids, "prompt": "Draw a client and an API",
        }).json()
        assert job["status"] == "queued"
        server.portal.call(consume)
        finished = server.get(base + "/jobs/" + job["id"], headers=editor).json()
        assert finished["status"] == "completed", finished
        assert len(objects()) == count
        if kind == "critique":
            rows = server.get(base + "/comments", headers=viewer).json()["comments"]
            assert len(rows) == 1 and rows[0]["ai"] and rows[0]["object_id"] in ids
        else:
            payload = {"operation_id": finished["result"]["operation_id"]}
            operations = server.get(base + "/ai", headers=editor).json()["operations"]
            assert operations[0]["operation_id"] == payload["operation_id"]
            assert operations[0]["kind"] == kind
            assert server.post(base + "/ai/undo", headers=viewer, json=payload).status_code == 403
            assert server.post(base + "/ai/undo", headers=editor, json=payload).is_success
            assert sorted(objects(), key=lambda o: o["x"]) == before
            for role in ("viewer","commenter"):
                denied = {"Authorization":"Bearer "+session[role+"_token"]}
                assert server.post(base+"/ai/redo",headers=denied,json=payload).status_code == 403
            restored = server.post(base+"/ai/redo",headers=owner,json={**payload,"version":1})
            assert restored.json()["undo"]["redo"] is True
            assert len(objects()) == count
            assert server.post(base+"/ai/undo",headers=editor,json={**payload,"version":0}).status_code == 409
            assert server.post(base+"/ai/undo",headers=editor,json={**payload,"version":2}).is_success
            assert sorted(objects(), key=lambda o: o["x"]) == before


def test_workspace_deletion_clears_realtime_state(server):
    session = server.post("/api/eval/session").json()
    board = session["board_id"]
    base = "/api/boards/" + board
    owner = {"Authorization": "Bearer " + session["owner_token"]}
    workspace = server.get(base, headers=owner).json()["workspace_id"]
    note = {"type": "sticky", "x": 5, "y": 5, "w": 100, "h": 100, "text": "Review"}
    obj = server.post(base + "/objects", headers=owner, json=note).json()
    assert server.post(base + "/comments", headers=owner, json={
        "object_id": obj["id"], "text": "Ready",
    }).is_success
    assert server.post(base + "/versions", headers=owner, json={"name": "Draft"}).is_success

    # Access denial alone would also pass if orphaned Yjs data remained.
    async def stored():
        async with engine.connect() as conn:
            row = await conn.execute(sa.text("""
                SELECT EXISTS(SELECT FROM rt_boards WHERE board_id = :id),
                       EXISTS(SELECT FROM rt_versions WHERE board_id = :id),
                       EXISTS(SELECT FROM comments WHERE board_id = :id)
            """), {"id": board})
            return tuple(row.one())

    assert server.portal.call(stored) == (True, True, True)
    assert server.delete("/api/workspaces/" + workspace, headers=owner).is_success
    assert server.portal.call(stored) == (False, False, False)
    assert server.post(base + "/objects", headers=owner, json=note).status_code == 403
