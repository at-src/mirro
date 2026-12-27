# Running and deploying Mirro

## Docker Compose

Follow the [quick start](../README.md#run-locally). The [Compose file](../compose.yaml) starts PostgreSQL 16, Redis 7 with append-only persistence, FastAPI, two Node processes, the Python worker and Caddy. Only the web gateway publishes ports. Use a fresh project name and volumes for tests.

| Setting in the root [.env.example](../.env.example) | Purpose |
| --- | --- |
| `POSTGRES_PASSWORD` | Independent URL-safe database password. The generated connection URI embeds this value. Set it before first boot. |
| `INTERNAL_SECRET` | Shared by the API, worker and realtime commands. Keep it out of browser builds. |
| `JWT_SECRET` | Signs user tokens. Use an independent random value of at least 32 characters. Rotation invalidates sessions. |
| `SITE_ADDRESS` | Leave `:80` for local HTTP. Use the public hostname for Caddy's automatic HTTPS. |
| `MIRRO_HTTP_BIND`, `MIRRO_HTTPS_BIND` | Defaults are 80 and 443. For a local alternate port use values such as `127.0.0.1:18080` and `127.0.0.1:18443`. |
| `ENABLE_EVAL` | Off by default. When enabled, anyone with access can create test boards and role tokens. Disable after assessment. |
| `DEEPSEEK_API_KEY`, `DEEPSEEK_BUDGET_USD`, `DEEPSEEK_RESERVE_USD` | Worker only. Set the key, cumulative spending cap per database and minimum provider balance in the private `.env` file. Both amounts must be positive decimal USD values. Missing or invalid limits disable inference. Use the same settings on every worker. |
| `PASCAL_API_KEY`, `PASCAL_MODEL` | API only. Speech defaults to `whisper-large-v3-turbo`. |

Keep environment files outside the Docker build contexts. Never use a `VITE_` variable for a credential. Recreate the affected service after changing its environment. [Provider and retry details](../api/README.md) explain the separate usage ledger and the limits of cost estimates.

## Native development

Install Python 3.12, Node 22, PostgreSQL and Redis. Create an empty database owned by the development account. In a local checkout copy `.env.example` to `.env`, set the secrets and uncomment the native connection settings. Supply your own database URI and Redis URL. The native launcher also accepts an ignored `.local/native.env` override. Exported process variables take priority.

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install -r api/requirements.txt
python -m pip check
npm --prefix realtime ci
npm --prefix web ci
npm --prefix realtime run build
npm --prefix web run build
python dev.py
```

On Windows, activate with `.venv\Scripts\Activate.ps1`. The launcher starts the API on 8000, the worker, two sockets on 4000 and 4001, Vite on 5173 and the production preview on 4173. Use `http://127.0.0.1:4173` for service worker and offline reload tests. The development build supports `?replica=2` for explicit routing. Keep native service ports private.

## Storage and upgrades

[API initialization](../api/db.py) creates missing SQLAlchemy tables and indexes. [Realtime initialization](../realtime/src/store.ts) installs its tables, checks the parent board relationship and adds missing AI history columns. PostgreSQL transaction advisory locks serialize concurrent starts. Repeated startup is supported. Review any existing installation for orphaned boards before upgrading. There is no general downgrade tool.

PostgreSQL holds the authoritative documents and job records. Redis holds pending delivery data and rate limits. Preserve the named volumes, including Caddy certificate storage. Before an upgrade take a database backup outside the checkout and verify it in a separate database. A board history restore cannot recover a lost database. Never use `docker compose down -v` on the live instance.

## HTTPS and Vercel

1. Give the host a stable address. Point a hostname at it, set `SITE_ADDRESS` and allow inbound TCP 80 and 443. Keep the database ports and internal service routes private. Start the Compose stack and check health.
2. For same-origin hosting, Caddy serves the web bundle, `/api` and `/ws`. For the split deployment, set the Vercel project root to `web`, select Vite, and replace the API destination in [vercel.json](../web/vercel.json) with your gateway **before deploying a fork**.
3. Vercel forwards same-origin API requests. [Vite](../web/vite.config.ts) embeds the corresponding secure WebSocket origin at build time. Caddy routes each new connection to a replica. No wildcard API CORS grant is needed. The WebSocket handshake authenticates its own bearer token. Keep query strings and invitation URLs out of logs.
4. Rebuild after a gateway address change. Verify a new browser can register, open a deep link, edit from two profiles and reconnect. Test microphone permission over HTTPS. Check both the public and gateway hostnames. The live host uses an IP-derived hostname. Releasing the address while a frontend still points to it is unsafe.

## Service checks

```sh
docker compose config -q
docker compose ps
docker compose exec -T web caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose exec -T worker python worker.py --health
docker compose exec -T redis redis-cli ping
curl -fsS http://localhost/api/health
```

Use the public HTTPS URL instead of localhost on a TLS installation. The API health route runs a database query. Also check worker and realtime health, since a passing API probe alone does not prove job processing or socket delivery. Allow the worker to finish its current attempt during shutdown. Replace replicas one at a time and verify reconnection before replacing the other. Both processes still share a host.

[GitHub Actions](../.github/workflows/check.yml) builds and boots a disposable Compose project and verifies persistence after container recreation. [Testing](TESTING.md) includes the native failure lab and public smoke tests.
