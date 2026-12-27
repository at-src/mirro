"""Integration tests use DATABASE_URL, a dedicated, disposable Postgres database."""
import os
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import httpx
import jwt
import pytest
from fastapi.testclient import TestClient

import accounts
import bridge
import db
from main import app
import discussions
import facilitation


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


def test_share_reuse_concurrency_and_revocation(client, monkeypatch):
    session = client.post("/api/eval/session").json()
    owner = token(session["owner_token"])
    path = "/api/boards/" + session["board_id"] + "/shares"

    def create(role):
        res = client.post(path, headers=owner, json={"role": role})
        assert res.status_code == 200
        return res.json()

    with ThreadPoolExecutor(max_workers=10) as pool:
        copies = list(pool.map(create, ["editor"] * 10))
    first = copies[0]
    assert all(c == first for c in copies)
    commenter = create("commenter")
    viewer = create("viewer")
    assert len({first["token"], commenter["token"], viewer["token"]}) == 3
    listed = client.get(path, headers=owner).json()["shares"]
    assert len(listed) == 3
    assert all(s["reusable"] and "token" not in s and "token_hash" not in s for s in listed)
    for role in ("editor", "commenter", "viewer"):
        h = token(session[role + "_token"])
        assert client.get(path, headers=h).status_code == 403
        assert client.post(path, headers=h, json={"role": role}).status_code == 403
        assert client.delete(path + "/" + first["id"], headers=h).status_code == 403

    assert client.delete(path + "/" + first["id"], headers=owner).is_success
    stale = {"role": "editor", "existing_id": first["id"]}
    assert client.post(path, headers=owner, json=stale).status_code == 409
    assert len(client.get(path, headers=owner).json()["shares"]) == 2
    assert create("editor")["token"] != first["token"]
    assert client.post("/api/join", headers=owner, json=first).status_code == 404
    assert create("viewer") == viewer

    # Simulate an earlier random link that cannot be recovered from its hash.
    original = accounts.invite_token
    monkeypatch.setattr(accounts, "invite_token", lambda *args: "earlier-test-token")
    old = create("viewer")
    monkeypatch.setattr(accounts, "invite_token", original)
    listed = client.get(path, headers=owner).json()["shares"]
    assert [s["id"] for s in listed if not s["reusable"]] == [old["id"]]
    assert create("viewer") == viewer
    assert client.post("/api/join", headers=owner, json=old).is_success
    assert client.delete(path + "/" + old["id"], headers=owner).is_success
    assert client.post("/api/join", headers=owner, json=old).status_code == 404


def test_mentions_and_replies(client, monkeypatch):
    async def only_note(board_id, path):
        assert path == "objects/note"
        return {"id": "note"}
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
    assert client.post(path, headers=commenter, json=comment).is_success
    mark_all = "/api/notifications/read-all"
    assert client.post(mark_all).status_code == 401
    assert client.post(mark_all, headers=editor).json() == {"updated": 2}
    assert client.post(mark_all, headers=editor).json() == {"updated": 0}
    inbox = client.get("/api/notifications", headers=editor).json()
    assert inbox["unread_count"] == 0 and len(inbox["notifications"]) == 2
    assert client.get("/api/notifications", headers=commenter).json()["unread_count"] == 1


def test_notification_ownership_retries_and_revocation(client, monkeypatch):
    async def anchor(board_id, path):
        return {"id": "note"}
    monkeypatch.setattr(discussions, "realtime", anchor)
    session = client.post("/api/eval/session").json()
    owner, editor, viewer = [token(session[r+"_token"]) for r in ("owner","editor","viewer")]
    board = "/api/boards/" + session["board_id"]
    editor_id = client.get("/api/me",headers=editor).json()["id"]
    owner_id = client.get("/api/me",headers=owner).json()["id"]
    def inbox(auth):
        return client.get("/api/notifications",headers=auth).json()
    body = {"object_id":"note","text":"Review@Editor @Owner", "mentions":[editor_id,editor_id,owner_id]}
    headers = {**owner, "Idempotency-Key": "one-message"}
    def send(_):
        return client.post(board+"/comments",headers=headers,json=body).json()["id"]
    with ThreadPoolExecutor(3) as pool:
        assert len(set(pool.map(send, range(3)))) == 1
    assert client.post(board+"/comments",headers=headers,json={**body,"text":"changed"}).status_code == 409
    assert inbox(owner)["unread_count"] == 0
    data = inbox(editor)
    assert data["unread_count"] == len(data["notifications"]) == 1
    item = data["notifications"][0]
    assert item["board_name"] == "Evaluation board" and item["name"] == "Owner"
    read = "/api/notifications/"+item["id"]+"/read"
    assert client.post(read,headers=viewer).status_code == 404
    assert inbox(editor)["unread_count"] == 1
    assert client.post(read,headers=editor).is_success
    assert inbox(editor)["unread_count"] == 0
    assert client.delete(board+"/members/"+editor_id,headers=owner).is_success
    assert client.post(board+"/comments",headers=owner,json=body).is_success
    assert inbox(editor) == {"notifications":[],"unread_count":0}
    assert client.post(read,headers=editor).status_code == 404


def test_dropdown_disambiguates_names_when_signaling_is_down(client, monkeypatch):
    async def anchor(board_id, path):
        return {"id":"note"}
    async def unavailable(*args):
        raise TimeoutError
    monkeypatch.setattr(discussions,"realtime",anchor)
    if app.state.redis is not None:
        monkeypatch.setattr(app.state.redis,"publish",unavailable)
    session = client.post("/api/eval/session").json()
    owner, editor, viewer = [token(session[r+"_token"]) for r in ("owner","editor","viewer")]
    editor_id = client.get("/api/me",headers=editor).json()["id"]
    viewer_id = client.get("/api/me",headers=viewer).json()["id"]
    async def rename():
        async with db.engine.begin() as conn:
            await conn.execute(db.users.update().where(db.users.c.id.in_([editor_id,viewer_id])).values(name="Sam Lee"))
    client.portal.call(rename)
    path = "/api/boards/"+session["board_id"]+"/comments"
    assert client.post(path,headers=owner,json={
        "object_id":"note","text":"@Sam Lee please check","mentions":[editor_id]
    }).is_success
    assert client.get("/api/notifications",headers=editor).json()["unread_count"] == 1
    assert client.get("/api/notifications",headers=viewer).json()["unread_count"] == 0


def test_workspace_owner_can_rename_and_delete_in_isolation(client):
    session = client.post("/api/eval/session").json()
    owner = token(session["owner_token"])
    spaces = "/api/workspaces"
    keep = "/api/boards/" + session["board_id"]
    for name in ("", "   ", "x" * 121):
        assert client.post(spaces, headers=owner, json={"name": name}).status_code == 422
    wid = client.post(spaces, headers=owner, json={"name": "Engineering"}).json()["id"]
    path = f"{spaces}/{wid}"
    make = {"name": "Architecture", "workspace_id": wid}
    board = client.post("/api/boards", headers=owner, json=make).json()["id"]
    board_path = f"/api/boards/{board}"
    share = client.post(board_path + "/shares", headers=owner, json={"role": "viewer"}).json()
    rename = {"name": "  Platform  "}
    assert client.patch(path, json=rename).status_code == 401
    assert client.delete(path).status_code == 401
    for role in ("viewer", "commenter", "editor"):
        guest = token(session[role + "_token"])
        email = client.get("/api/me", headers=guest).json()["email"]
        invite = {"email": email, "role": role}
        assert client.post(path + "/members", headers=owner, json=invite).is_success
        assert client.patch(path, headers=guest, json=rename).status_code == 403
        assert client.delete(path, headers=guest).status_code == 403
    for name in ("", "   ", "x" * 121):
        assert client.patch(path, headers=owner, json={"name": name}).status_code == 422
    assert client.patch(path, headers=owner, json=rename).json()["name"] == "Platform"
    assert client.get(spaces, headers=guest).json()["workspaces"][0]["name"] == "Platform"
    assert client.get(board_path, headers=guest).json()["role"] == "editor"
    assert client.delete(path, headers=owner).is_success
    assert client.get(spaces, headers=guest).json()["workspaces"] == []
    for user in (owner, guest):
        assert client.get(board_path, headers=user).status_code == 403
        assert client.get("/internal/boards/" + board + "/access", headers={
            **user, "X-Internal-Secret": "test-internal"
        }).status_code == 403
        assert client.get(keep, headers=user).is_success
    assert client.post("/api/join", headers=guest, json=share).status_code == 404
    assert client.post("/api/boards", headers=owner, json=make).status_code == 403
    assert client.patch(path, headers=owner, json=rename).status_code == 403
    assert client.delete(path, headers=owner).status_code == 403


def test_change_workspace_role_keeps_board_overrides_and_revocations(client):
    session = client.post("/api/eval/session").json()
    owner = token(session["owner_token"])
    viewer = token(session["viewer_token"])
    user = client.get("/api/me", headers=viewer).json()
    workspace = client.post("/api/workspaces", headers=owner, json={"name": "Team"}).json()["id"]
    invite_path = f"/api/workspaces/{workspace}/members"
    make = {"workspace_id": workspace, "name": "Board"}

    def invite(role):
        response = client.post(invite_path, headers=owner, json={"email": user["email"], "role": role})
        assert response.status_code == 200, response.text

    def create(i):
        board = client.post("/api/boards", headers=owner, json={**make, "name": f"Board {i}"})
        assert board.status_code == 200, board.text
        return "/api/boards/" + board.json()["id"]

    # Board creation and grants share a workspace lock. Both commit orders
    # must produce identical inherited access.
    with ThreadPoolExecutor(max_workers=5) as pool:
        joined = pool.submit(invite, "editor")
        boards = list(pool.map(create, range(5)))
        joined.result()
    assert all(client.get(p, headers=viewer).json()["role"] == "editor" for p in boards)
    suffix = "/members/" + user["id"]
    assert client.delete(boards[0] + suffix, headers=owner).is_success
    assert client.patch(boards[1] + suffix, headers=owner, json={"role": "commenter"}).is_success
    invite("viewer")
    assert client.get(boards[0], headers=viewer).status_code == 403
    assert client.get(boards[1], headers=viewer).json()["role"] == "commenter"
    assert client.get(boards[2], headers=viewer).json()["role"] == "viewer"
    assert client.post("/api/boards", headers=viewer, json=make).status_code == 403
    assert client.get(create(5), headers=viewer).json()["role"] == "viewer"
    assert client.delete(invite_path + "/" + user["id"], headers=owner).is_success
    assert client.get(boards[1], headers=viewer).json()["role"] == "commenter"
    assert client.get(boards[2], headers=viewer).status_code == 403


def test_downgrade_during_comment_authorization(client, monkeypatch):
    session = client.post("/api/eval/session").json()
    owner = token(session["owner_token"])
    editor = token(session["editor_token"])
    editor_id = client.get("/api/me", headers=editor).json()["id"]
    path = f"/api/boards/{session['board_id']}/comments"

    async def check_object(board_id, endpoint):
        # Simulate an administrator downgrading the writer during Node I/O.
        async with db.engine.begin() as conn:
            await conn.execute(db.members.update().where(
                db.members.c.user_id == editor_id, db.members.c.board_id == board_id
            ).values(role="viewer"))
        return {"id": "note"}

    monkeypatch.setattr(discussions, "realtime", check_object)
    r = client.post(path, headers=editor, json={"object_id": "note", "text": "Private"})
    assert r.status_code == 403
    assert not client.get(path, headers=owner).json()["comments"]


def test_input_guards_and_eval_contract(client, monkeypatch):
    session = client.post("/api/eval/session")
    assert session.headers["cache-control"] == "no-store"
    data = session.json()
    base = "/api/boards/" + data["board_id"]
    owner = token(data["owner_token"])
    owner_id = client.get("/api/me", headers=owner).json()["id"]
    expired = jwt.encode({"sub": owner_id, "iat": 1, "exp": 2}, os.environ["JWT_SECRET"], algorithm="HS256")
    assert client.get(base, headers=token(expired)).status_code == 401
    assert client.delete(base + "/members/" + owner_id, headers=owner).status_code == 400
    assert client.get("/api/boards/bad%00id", headers=owner).status_code == 422
    assert client.patch(base, json={"name": "bad\x00name"}, headers=owner).status_code == 422
    assert client.post(base + "/comments", headers=owner, json={"object_id": "x", "text": "ok", "parent_id": ""}).status_code == 422
    assert client.post(base + "/comments", headers=owner, json={"object_id": "x", "text": "bad\x00text"}).status_code == 422

    async def snapshot(board_id, path):
        return {"objects": [{"id": "x"}], "generation": 3, "revision": 22}

    monkeypatch.setattr(bridge, "realtime", snapshot)
    assert client.get(base + "/objects", headers=owner).json() == {"objects": [{"id": "x"}]}


def test_per_account_auth_limit(client, monkeypatch):
    if not os.getenv("REDIS_URL"):
        pytest.skip("requires REDIS_URL")
    async def fake_hash(_password):
        return "unused"
    monkeypatch.setattr(accounts, "hash_password", fake_hash)
    # Freeze the bucket without changing monotonic test timeouts.
    import security
    from types import SimpleNamespace
    monkeypatch.setattr(security, "time", SimpleNamespace(time=lambda: 60))
    body = {"email": f"{uuid4()}@example.org", "password": "wrong password"}
    for _ in range(12):
        assert client.post("/api/auth/login", json=body).status_code == 401
    limited = client.post("/api/auth/login", json={**body, "email": body["email"].upper()})
    assert limited.status_code == 429
    assert limited.headers["retry-after"] == "60"


def test_transcription_rejects_malformed_provider_results(client, monkeypatch):
    session = client.post("/api/eval/session").json()
    path = f"/api/boards/{session['board_id']}/transcribe"
    user = token(session["editor_token"])
    results = iter([[], {"text":123}, {"text":"bad\x00response"}, {"text":"\U0001f9ea"*50001},
                    {"text":"  "}, {"text":" Good note "}])
    async def success(_):
        return httpx.Response(200, json=next(results))
    async def admitted(_):
        pass
    original = httpx.AsyncClient
    monkeypatch.setenv("PASCAL_API_KEY", "test-provider")
    monkeypatch.setattr(facilitation, "quota", admitted)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: original(
        **kw, transport=httpx.MockTransport(success)
    ))
    def record(headers):
        return client.post(path, headers=headers, files={"file":("voice.webm", b"test", "audio/webm")})
    assert record(token(session["viewer_token"])).status_code == 403
    for status in (502,502,502,502,422):
        assert record(user).status_code == status
    assert record(user).json() == {"text":"Good note"}
