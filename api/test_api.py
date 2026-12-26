"""Integration tests use DATABASE_URL, a dedicated, disposable Postgres database."""
import os
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from main import app
import discussions


@pytest.fixture()
def client(monkeypatch):
    if not os.getenv("DATABASE_URL", "").endswith("_test"):
        pytest.skip("requires DATABASE_URL pointing to a database ending in _test")
    monkeypatch.setenv("JWT_SECRET", "a" * 32)
    monkeypatch.setenv("INTERNAL_SECRET", "test-internal")
    monkeypatch.setenv("ENABLE_EVAL", "true")
    with TestClient(app) as c:
        yield c


def token(t):
    return {"Authorization": f"Bearer {t}"}


def test_permissions(client, monkeypatch):
    session = client.post("/api/eval/session").json()
    assert set(session) == {"board_id", "owner_token", "editor_token", "commenter_token", "viewer_token"}
    base = "/api/boards/" + session["board_id"]
    assert client.get(base).status_code == 401
    assert client.get(base + "/members", headers=token("bad")).status_code == 401
    for role in ("viewer", "commenter", "editor", "owner"):
        h = token(session[role + "_token"])
        assert client.get(base, headers=h).json()["role"] == role
        assert client.get("/internal" + base[4:] + "/access", headers=h).status_code == 403
        if role in ("viewer", "commenter"):
            assert client.post(base + "/objects", json={}, headers=h).status_code == 403
            assert client.patch(base + "/objects/note", json={}, headers=h).status_code == 403
            assert client.post(base + "/jobs", json={"kind": "summary"}, headers=h).status_code == 403
        if role != "owner":
            assert client.post(base + "/versions/v/restore", headers=h).status_code == 403
    assert client.get("/internal" + base[4:] + "/access", headers={
        **h, "X-Internal-Secret": "test-internal"
    }).json()["role"] == "owner"
    monkeypatch.setenv("ENABLE_EVAL", "false")
    assert client.post("/api/eval/session").status_code == 404
    assert client.get(base + "/objects", headers=h).status_code == 404


def test_accounts(client):
    def account():
        body = {"name": "Sam", "email": f"{uuid4()}@example.org", "password": "my passphrase"}
        assert client.post("/api/auth/register", json=body).status_code == 200
        assert client.post("/api/auth/register", json=body).status_code == 409
        data = client.post("/api/auth/login", json=body).json()
        return token(data["token"]), data["user"]
    owner, _ = account()
    guest, user = account()
    board = client.post("/api/boards", json={"name": "X"}, headers=owner).json()
    work = f"/api/workspaces/{board['workspace_id']}/members"
    base = "/api/boards/" + board["id"]
    assert client.get(base, headers=guest).status_code == 403
    assert client.post(work, json={"email": user["email"], "role": "viewer"}, headers=owner).is_success
    assert client.get(base, headers=guest).json()["role"] == "viewer"
    assert client.delete(work + "/" + user["id"], headers=owner).is_success
    assert client.get(base, headers=guest).status_code == 403
    share = client.post(base + "/shares", json={"role":"editor"}, headers=owner).json()
    assert client.post("/api/join", json=share, headers=guest).json()["role"] == "editor"
    assert client.delete(base + "/shares/" + share["id"], headers=owner).is_success
    assert client.patch(base + "/members/" + user["id"], json={"role":"viewer"}, headers=owner).is_success
    assert client.post("/api/join", json=share, headers=guest).status_code == 404
    assert client.get(base, headers=guest).json()["role"] == "viewer"
    assert client.delete(base, headers=guest).status_code == 403
    assert client.delete(base, headers=owner).is_success


def test_mentions_and_replies(client, monkeypatch):
    async def only_note(*args):
        return {"objects": [{"id": "note"}]}
    monkeypatch.setattr(discussions, "realtime", only_note)
    session = client.post("/api/eval/session").json()
    path = f"/api/boards/{session['board_id']}/comments"
    commenter, editor, viewer = [token(session[r + "_token"]) for r in ("commenter", "editor", "viewer")]
    comment = {"object_id": "note", "text": "@Editor review this"}
    assert client.post(path, headers=viewer, json=comment).status_code == 403
    first = client.post(path, headers=commenter, json=comment).json()
    assert client.get("/api/notifications", headers=editor).json()["notifications"][0]["kind"] == "mention"
    assert client.post(path, headers=editor, json={
        "object_id": "note", "parent_id": first["id"], "text": "Thanks!"
    }).is_success
    assert client.get("/api/notifications", headers=commenter).json()["notifications"][0]["kind"] == "reply"
    assert len(client.get(path, headers=editor).json()["comments"]) == 2
