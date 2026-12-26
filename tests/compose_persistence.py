"""Only for the dedicated ephemeral Compose project in GitHub Actions."""
import json
import os
import subprocess
import time
from urllib.request import Request, urlopen

if os.getenv("GITHUB_ACTIONS") != "true" or os.getenv("COMPOSE_PROJECT_NAME") != "mirro-ci":
    raise SystemExit("CI-only container recreation test")


def compose(*args):
    return subprocess.check_output(["docker", "compose", *args], timeout=230)


def api(path, method="GET", token="", obj=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    data = json.dumps(obj).encode() if obj else None
    req = Request(os.environ["BASE_URL"] + "/api" + path, data, headers, method=method)
    with urlopen(req, timeout=12) as response:
        return json.load(response)


session = api("/eval/session", "POST")
path = "/boards/" + session["board_id"] + "/objects"
owner = session["owner_token"]
note = dict(type="sticky", x=10, y=20, w=150, h=90, text="Keep me")
created = api(path, "POST", owner, note)
redis = ("exec", "-T", "redis", "redis-cli")
assert compose(*redis, "SET", "mirro:volume-check", "preserved").strip() == b"OK"
compose("down", "--timeout", "120")
compose("up", "--wait", "--wait-timeout", "180")
for attempt in range(15):
    try:
        api("/health")
        break
    except OSError:
        time.sleep(1)
assert api(path, token=owner)["objects"] == [{**note, **created}]
assert compose(*redis, "GET", "mirro:volume-check").strip() == b"preserved"
print("PostgreSQL and Redis data survived container recreation")
