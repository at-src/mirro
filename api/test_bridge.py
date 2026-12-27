"""The fallback is safe only before sending, or for idempotent operations."""
import httpx
import pytest
from fastapi import HTTPException

import bridge


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path,method,failure,expected",
    [
        ("objects", "GET", httpx.ReadTimeout, 200),
        ("state", "GET", 502, 200),
        ("objects", "POST", httpx.ConnectError, 200),
        ("objects/o", "PATCH", httpx.ConnectTimeout, 200),
        ("ai", "POST", httpx.RemoteProtocolError, 200),
        ("ai/undo", "POST", 503, 200),
        ("ai/redo", "POST", 503, 200),
        ("objects", "POST", httpx.ReadTimeout, 503),
        ("objects/o", "PATCH", httpx.WriteError, 503),
        ("versions", "POST", 503, 503),
        ("versions/abc/restore", "POST", 504, 504),
        ("objects", "GET", 403, 403),
        ("objects", "GET", 404, 404),
    ],
)
async def test_realtime_fallback(monkeypatch, path, method, failure, expected):
    requests = []

    async def handle(request):
        assert request.headers["x-internal-secret"] == "mock-internal"
        assert request.url.path == f"/internal/boards/demo/{path}"
        requests.append(request)
        if request.url.host == "primary":
            if isinstance(failure, int):
                return httpx.Response(failure, json={"detail": "failed"})
            raise failure("not delivered", request=request)
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setenv("INTERNAL_SECRET", "mock-internal")
    monkeypatch.setenv("REALTIME_FALLBACK_URL", "http://secondary:4000/")
    async with httpx.AsyncClient(base_url="http://primary:4000", transport=httpx.MockTransport(handle)) as client:
        monkeypatch.setattr(bridge, "client", client)
        payload = None if method == "GET" else {"job_id": "test"}
        if expected == 200:
            assert await bridge.realtime("demo", path, payload, method) == {"ok": True}
            assert [r.url.host for r in requests] == ["primary", "secondary"]
            assert requests[0].content == requests[1].content
        else:
            with pytest.raises(HTTPException) as error:
                await bridge.realtime("demo", path, payload, method)
            assert error.value.status_code == expected
            assert len(requests) == 1
