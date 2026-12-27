# Mirro

[Open the live whiteboard](https://mirro-cyan.vercel.app) · [Deployment checks](docs/release.md) · [Performance measurements](docs/benchmark.md)

A collaborative whiteboard for retrospectives, diagrams and planning. Create a board, invite someone as an editor or commenter, and open the same board in a second browser profile. The board menu next to the title contains templates, version history and PNG, SVG and PDF exports. The facilitator can group selected stickies, generate a diagram, summarize the board or attach design feedback to individual objects.

![A retrospective with four editable frames](docs/retro.png)

## Canvas controls

- Pan with a two-finger scroll, the hand tool, Space + drag, or the middle mouse button. Pinch or use Ctrl + scroll to zoom around the pointer. A wheel that reports discrete lines zooms, while pixel-based scrolling pans.
- Click the lock in the drawing toolbar to keep placing objects with the same tool. Press Escape or choose Select to exit.
- Click with the text tool for an automatically sized label. Drag to give it a fixed wrapping width. Use Shift + Enter for a new line and Enter to finish.
- Start or end a connector within 16 screen pixels of a shape's edge to keep the chosen position as it moves or resizes. Drop near the center to let the endpoint turn toward the other object. The purple outline follows the visible text even when the label has a wider wrapping box. Drag an endpoint into empty space to detach it.

## Run with Docker Compose

Use Docker with the Compose plugin. Copy `.env.example` to `.env`. Generate independent URL-safe values for POSTGRES_PASSWORD, INTERNAL_SECRET and JWT_SECRET (at least 32 characters each). Run `openssl rand -hex 32` three times or use an equivalent local password generator. Set ENABLE_EVAL=true for a dedicated assessment environment only. Keep secrets outside Git.

```sh
docker compose config -q
docker compose up --build --wait --wait-timeout 180
docker compose ps
curl -fsS http://localhost/api/health
```

Open http://localhost, create an account and choose Retrospective. Postgres, Redis and Caddy use named volumes. Run `docker compose down` to stop the stack without discarding those volumes. The gateway serves the built React app and proxies only /api and /ws. Database and internal service ports stay inside Compose.

For HTTPS on a host with a DNS name, point it at the host, allow 80 and 443, set SITE_ADDRESS to the hostname, and recreate the web service. Microphone access and service worker caching require a secure browser context such as HTTPS or localhost. Compose serves the web, HTTP API and WebSocket gateway on one origin. Both realtime replicas share one machine in this configuration.

### Vercel frontend

Set the Vercel project root to `web` and use the Vite preset. Before deploying a fork, replace the API destination in `web/vercel.json` with your own HTTPS gateway. On Vercel, Vite derives the direct secure WebSocket address from that same destination. The API, realtime replicas, worker and stores continue running in Compose. Keep all provider and database secrets on the backend. The public frontend needs none of them.

The deployment uses an IP-based gateway hostname. Before releasing the address, take the frontend offline or move it to a gateway you control. After changing the gateway, redeploy the frontend and verify the evaluation routes, a board deep link and a live edit from another browser.

### Optional provider credentials

The root `.env` contains DEEPSEEK_API_KEY for the Python worker and PASCAL_API_KEY for the transcription API. Restart services after changes. The text provider is DeepSeek Flash with thinking disabled. Speech uses Pascal's whisper-large-v3-turbo. Do not put either key in web/, use a VITE_ prefix or paste a key into a browser. See [the provider and budget guide](api/README.md) and [live provider results](docs/providers.md).

Keep evaluation data disposable. Anyone reaching an enabled evaluation endpoint can mint board credentials. Disable it after judging. Protect the hostname, constrain provider spend and do not log socket query strings or invite links.

## Run natively

Requires Node 22, Python 3.12, PostgreSQL and Redis. Create an empty database. Export DATABASE_URL (postgresql://...), REDIS_URL, INTERNAL_SECRET and JWT_SECRET to all relevant processes. Set REALTIME_URL=http://127.0.0.1:4000 and API_URL=http://127.0.0.1:8000. Set ENABLE_EVAL=true for the tests. Service configuration is read from process environments. Use these commands in separate terminals from the repository root after dependency installation.

```sh
python -m venv .venv
# Activate the environment first
python -m pip install -r api/requirements.txt
npm --prefix realtime ci
npm --prefix web ci
npm --prefix realtime run build

python -m uvicorn main:app --app-dir api --port 8000
node realtime/dist/main.js
PORT=4001 node realtime/dist/main.js
python api/worker.py
npm --prefix web run dev -- --host 127.0.0.1
```

On PowerShell, set the second replica port with `$env:PORT=4001` in its own terminal. Open http://127.0.0.1:5173. Use `npm --prefix web run build` and `npm --prefix web run preview -- --host 127.0.0.1` for the offline-capable production bundle on port 4173.

For a single native launch after both builds, use `python dev.py` in the virtual environment instead of starting the six application processes separately. It reads `.env` and optional `.local/native.env` (local database URLs). Process environment variables have highest precedence. Restart after changing credentials. Database servers must be running before launch.

## Architecture

```mermaid
flowchart TD
  Web[React, Konva, Yjs and IndexedDB] --> Gateway[Caddy]
  Gateway -->|HTTP| API[FastAPI]
  Gateway -->|WebSockets| RT[Node Yjs replicas A and B]
  API -->|internal board commands| RT
  RT <-->|presence and sequence announcements| Redis[Redis Pub/Sub]
  API -->|job ID| Queue[Redis Streams]
  Queue --> Worker[Python worker]
  Worker -->|typed board edits| RT
  RT -->|snapshots, updates and inverses| PG[(PostgreSQL)]
  API -->|accounts, access, threads, job status| PG
  Worker --> PG
```

- [Realtime implementation](realtime/README.md) describes conflict behavior, write authorization, cross-replica locking, compaction, restore and undo.
- [HTTP API](api/CONTRACT.md) and [internal contracts](CONTRACT.md) define the document and service interfaces.
- [Walkthrough](docs/walkthrough.md) traces the code with a timed demo.
- [Benchmark](docs/benchmark.md) describes the 2,000-object measurements and limitations.
- [Worker recovery](docs/worker.md) covers delivery, replay, charge limits and crash handling.
- [Release checks](docs/release.md) covers the isolated fault lab and deployment gates.
- [Pre-release audit](docs/audit.md) maps the rubric to source files, regressions and remaining live checks.

## Assessment API

With ENABLE_EVAL=true, POST /api/eval/session with no body returns board_id, owner_token, editor_token, commenter_token and viewer_token. Use Authorization: Bearer followed by the appropriate token on object routes. An evaluator can open `/board/{board_id}#token={token}` in a fresh browser context. The app puts this credential in tab-scoped storage and clears the fragment. Do not distribute that URL. Use Share in the editor for normal collaboration.

| Method | Path | Contract |
|---|---|---|
| GET | /api/boards/{board_id}/objects | Returns an objects array |
| POST | /api/boards/{board_id}/objects | Accepts type, x, y, w, h, text and returns id |
| PATCH | /api/boards/{board_id}/objects/{id} | Accepts changed fields |

Supported types are sticky, rect, ellipse, text, connector and frame. Owners and editors may change objects. Commenters may post discussions. Viewers can read. Board restoration and membership management require ownership.

## Verification

Tests create data. Use disposable instances. For Python tests DATABASE_URL must end in _test. For realtime integration set TEST_DATABASE_URL and TEST_REDIS_URL separately. The full API pipeline test uses a running local Node service, a matching INTERNAL_SECRET and MIRRO_TEST_REALTIME=1. See [API test notes](api/README.md).

```sh
(cd api && python -m pytest -q)
npm --prefix realtime test
cd web
node tests/live.mjs
node tests/product.mjs
node tests/connectors.mjs
node tests/resize.mjs
node tests/shortcuts.mjs
node src/canvas/tests/run.mjs
node tests/benchmark.mjs
```

- Set BASE_URL to a disposable origin, then run `node tests/blackbox.mjs` from web/ for the public HTTP and WebSocket checks. For split hosting, set WS_ORIGIN to the trusted `wss://` gateway from the Vercel configuration, without the `/ws` path. Ten distinct account credentials exercise the REST and CRDT paths.
- live.mjs uses six Chrome contexts with distinct users. Set SIX_BROWSERS=1 for six browser processes or REPLICAS=2 against the development server to alternate between ports 4000 and 4001. It tests API edits, role restrictions, offline merge and restore.
- product.mjs defaults to the production preview on port 4173. It checks workspace controls, edits on a new blank board before socket sync, board sharing, mentions, replies and offline reloads.
- connectors.mjs checks snapping and reattachment on a disposable evaluation board. Two browser sessions verify movement, resize, undo, redo and reload.
- resize.mjs uses a fresh evaluation board to drag every corner of five object types at 28%, 50%, 100% and 200% zoom. It also checks cursor directions, ellipse text bounds, selection position and canvas alignment after offscreen editing.
- previews.mjs holds the editor's mouse down while a viewer follows a drawing, move and resize. It checks the object API before release, one undo per gesture, Escape and disconnect cleanup.
- shortcuts.mjs checks toolbar focus, keyboard navigation, clipboard actions, undo and text editing on a fresh evaluation board.
- ui-audit.mjs exercises role changes with an unsynced draft, board title reversion, recorder failure and narrow viewports. Set BASE_URL for this test. The default targets the lab gateway.
- The two browser flows default to installed Chrome. Set BASE_URL to the intended test origin. The isolated canvas and benchmark scripts use Playwright Chromium or CHROME_PATH.
- [Local verification record](docs/checks.md) distinguishes local tests, simulated providers and outstanding public checks.

## Operational limits

The initial schema is created at startup under advisory locks. Existing installations need explicit migrations for future schema changes. Comments and inbox notifications use polling. Active sockets revalidate membership periodically and check writes individually. Revoking a link prevents new joins. Separately remove existing members. See [deployment checks](docs/checks.md) before publishing.
