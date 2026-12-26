# Release checks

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

Use individual mode names after the command to run a subset. The supervisor requires free loopback ports 18170 through 18177. Its child processes receive generated test credentials. Only the synthetic provider endpoint runs in these tests. The lab does not use the developer stack or require a root .env file. It starts new stores, captures process logs in a temporary directory, and stops its own processes on exit. Paths are printed for local debugging. Treat raw logs and databases as private. A first install can be slow on Windows.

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

## Docker validation gate

Use an isolated host with free ports 80 and 443, Docker Engine and a current Docker Compose plugin. Use a dedicated project name and disposable .env as described in the README. Leave provider keys empty for these checks. Enable the evaluation routes. The following commands assume a Linux shell and a built test client in web/.

```sh
export COMPOSE_PROJECT_NAME=mirro-acceptance
export BASE_URL=http://127.0.0.1
docker compose config -q
docker compose build --pull
docker compose up --wait --wait-timeout 180
docker compose ps
docker compose exec -T web caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose exec -T worker python worker.py --health
curl -fsS "$BASE_URL/api/health"
node web/tests/blackbox.mjs
SIX_BROWSERS=1 node web/tests/live.mjs
node web/tests/product.mjs
WARM=1 node web/tests/benchmark.mjs
```

Check that only the web gateway publishes ports. Save a disposable board URL in a private browser session, add an object and record a version. Run `docker compose down --timeout 120` and repeat the up command. Reopen the board with the same login, verify objects and version history, then restore. Check both replicas and the worker are healthy after recreation. In CI the Compose job checks a saved object and a Redis marker across recreation. Never use the volume removal flag for an existing installation.

With two clients connected, stop one realtime container using `docker compose stop realtime`, test an edit and confirm it on the other client. Restart it with `docker compose start realtime` and repeat for realtime2. Check the worker can drain on SIGTERM and reconnect to the stream on restart. Repeat through HTTPS and WSS on the approved origin, including a physical microphone test, before submission. Test backup restoration in a separate database. The schema uses serialized startup DDL and explicit index and constraint additions. Back up before upgrading an older installation and inspect orphan records as described in the realtime notes.
