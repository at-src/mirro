# Testing Mirro

The [CI workflow](../.github/workflows/check.yml) builds from the two npm lockfiles and the Python requirements. Its integration job runs TypeScript compilation, backend tests and browser flows. Its Compose job boots the containers from scratch, exercises the gateway, recreates services and verifies that a board object and a Redis marker survive. See [workflow runs](https://github.com/at-src/mirro/actions).

## Check a disposable deployment

Start [Compose](../README.md#run-locally) with `ENABLE_EVAL=true`. The following Python 3 example uses the four real roles. It keeps their bearer tokens in memory. Every run creates another board.

```python
import json
from urllib.request import Request, urlopen

base = "http://localhost/api"

def call(method, path, token=None, payload=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    body = json.dumps(payload).encode() if payload is not None else None
    req = Request(base + path, data=body, headers=headers, method=method)
    with urlopen(req, timeout=30) as res:
        return json.load(res)

s = call("POST", "/eval/session")
assert set(s) == {"board_id", "owner_token", "editor_token", "commenter_token", "viewer_token"}
path = "/boards/" + s["board_id"] + "/objects"
note = dict(type="sticky", x=30, y=40, w=180, h=150, text="Check retries")
item = call("POST", path, s["owner_token"], note)
call("PATCH", path + "/" + item["id"], s["editor_token"], {"x": 160})
for key in ("commenter_token", "viewer_token"):
    objects = call("GET", path, s[key])["objects"]
    assert any(o["id"] == item["id"] and o["x"] == 160 for o in objects)
```

The [HTTP contract](../api/CONTRACT.md) covers login and discussions. The [black-box test](../web/tests/blackbox.mjs) also checks rejected writes, a revoked socket, concurrent field updates, offline branches, checkpoint rollover and restore. It registers ten writers in total. Use a fresh test environment and install Node 22 and Chrome before running the tests below.

```sh
npm --prefix web ci
export BASE_URL=http://localhost
node web/tests/blackbox.mjs
SIX_BROWSERS=1 node web/tests/live.mjs
node web/tests/mentions.mjs
node web/tests/product.mjs
```

For split hosting, set `WS_ORIGIN` to the trusted gateway's `wss://` origin without a path when running the black-box test. A same-origin installation derives it from `BASE_URL`. Do not use the fault supervisor against a shared installation.

## Find a regression

| Question | Test |
| --- | --- |
| Can a reader write through either WebSocket sync message? | [Node integration](../realtime/tests/integration.test.ts), [public contract](../web/tests/blackbox.mjs) |
| Can two replicas lose a write, restore a stale generation or apply a job twice? | [Store](../realtime/tests/store.test.ts), [integration](../realtime/tests/integration.test.ts) |
| Do browser edits survive reconnect and produce matching exports? | [Six browsers](../web/tests/live.mjs), [roles and offline access](../web/tests/ui-audit.mjs) |
| Can a user interact with the canvas at different zoom levels? | [Resize](../web/tests/resize.mjs), [connectors](../web/tests/connectors.mjs), [shortcuts](../web/tests/shortcuts.mjs), [previews](../web/tests/previews.mjs) |
| Does a reply generate one alert and open the right thread? | [Notification sessions](../web/tests/mentions.mjs), [API tests](../api/test_api.py) |
| Can the worker recover from crashes, duplicate delivery and a lost response? | [Worker](../api/test_worker.py), [recovery](../api/test_recovery.py), [spend guard](../api/test_spend.py) |
| Can a second editor undo an AI edit without losing subsequent work? | [Provider scenarios](../web/tests/providers.mjs), [document tests](../realtime/tests/document.test.ts) |

The Python suite requires a disposable database whose name ends in `_test`. Realtime integration uses `TEST_DATABASE_URL` and `TEST_REDIS_URL`. The lab below configures them. A plain `npm --prefix realtime test` without the integration variables can skip database checks. Both npm builds run the TypeScript compiler. This project has no separate lint script.

## Release evidence

On 27 December 2026 the [public application](https://mirro-accio.vercel.app) passed the role and mutation contract, ten-editor convergence and six separate Chrome processes. The six-browser run compared actual SVG labels and checked PNG and PDF downloads. Separate tests exercised account creation, both templates, unread counts, thread navigation and mark all as read across sessions.

The browser suite with fixtures covers failure paths without making chargeable requests. The [provider report](providers.md) separates live inference results from fixtures. See [performance](PERFORMANCE.md) for misses as well as passes, [earlier regression evidence](audit.md) for the original defects and [the previous coverage table](checks.md) for the initial suite.

The 27 December native runs passed 47 Python tests and 28 realtime tests. Fault checks verified acknowledged writes after a Redis interruption, individual replica loss and a store restart. The evaluation gate check returned 404 for all four disabled routes while preserving ordinary API access. These are results across runs. The first combined run passed the browser scenarios and then hit a database readiness race during the load test. A repeat passed fault recovery but timed out waiting for a simulated clustering response. The same live operation passed with the external provider.

The isolated browser rerun passed the simulated clustering retry, including the check that a lost response produces only one job. A separate load and gates run completed after the readiness fix. Its first local navigation missed the performance target.

## Disposable native stack

Use Node 22, Python 3.12 in a virtual environment, Caddy 2, Chrome, PostgreSQL with the pg_stat_statements module and Redis with its CLI. The store supervisor uses Bash on Linux. Windows uses WSL with Ubuntu-22.04 by default. Set LAB_WSL for another installed distribution. The Windows side needs Node, Python, Caddy and Chrome. The Linux side needs pg_config, initdb, pg_ctl, createdb, psql, redis-server and redis-cli.

From the repository root with the virtual environment activated, set CADDY_BIN and CHROME_PATH to the installed executables and run

```sh
python -m pip install -r api/requirements.txt
python -m pip check
npm --prefix realtime ci
npm --prefix web ci
npm --prefix realtime run build
npm --prefix web run build
python -u tests/run_release.py
```

Use individual mode names after the command to run a subset. The supervisor requires free loopback ports 18170 through 18177. Its child processes receive generated test credentials. Only the synthetic provider endpoint runs in these tests. The lab uses its own environment and checks that PostgreSQL accepts a query from the application host after restart. It starts new stores, captures process logs in a temporary directory, and stops its own processes on exit. Paths are printed for local debugging. Treat raw logs and databases as private. A first install can be slow on Windows.

For a separate build directory, set LAB_WEB_DIST to the directory containing the built index.html and LAB_RT_MAIN to the compiled Node entry point. The latter must be able to resolve the realtime package dependencies. The default paths are web/dist and realtime/dist/main.js. The dedicated web readiness listener serves the actual HTML shell on container loopback port 8090. It has no published port.

| Mode | What it exercises |
| --- | --- |
| suites | Node tests in separate SQL schemas, Python tests including the real Node bridge and worker crash recovery, standalone canvas interactions and downloads |
| faults | Public API and WebSockets, ten writers, five disconnected branches, Redis interruption, individual and dual replica failure, PostgreSQL restart and restore |
| ui | Six Chrome processes, accounts and roles, sync, history, offline reload, AI progress, cross-user undo, critique and transcription with a local fixture |
| load | Six REST writers, 2,000 objects, restart of both replicas and PostgreSQL, fresh contexts and warm reloads, panning, process memory and statement timings |
| gates | Restart FastAPI without ENABLE_EVAL, check all four evaluation routes are disabled and verify owner access to ordinary board metadata and state |

The fault runner saves each acknowledged object by ID. After each outage it compares the full sorted objects on all peers and the reader API against its expected set. It uses normal public HTTP requests and Yjs client messages. The parent alone can interrupt the dedicated services. PostgreSQL restarts cleanly and Node replicas are killed abruptly. This checks durable committed data and stale-client isolation. It does not simulate disk failure. The ten-editor latency samples measure one local socket mutation through observation by the next socket. This is a mix of same-replica and cross-replica delivery.

After shutdown, the supervisor retains the isolated Linux data directory listed in stores.log and the temporary process logs for diagnosis. These contain disposable test data. Remove them after reviewing results. Never publish raw logs.
