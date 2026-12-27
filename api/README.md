# Mirro API and facilitator worker

Run both commands from `api/` using Python 3.12 and dependencies in `requirements.txt`. Each process reads its environment at launch. The service starts with an idempotent SQLAlchemy schema bootstrap serialized by a PostgreSQL transaction advisory lock. Existing tables are left unchanged.

```sh
uvicorn main:app --host 0.0.0.0 --port 8000
# Start the independent Redis consumer in a second process
python worker.py
```

Set `DATABASE_URL` to a PostgreSQL URI, `REALTIME_URL` to the private Node service, `REDIS_URL` to a Redis 6+ database, `JWT_SECRET` to a random value of at least 32 characters, and `INTERNAL_SECRET` to a separate random value shared with Node. Keep `/internal` private. Expose only `/api` through the gateway. `ENABLE_EVAL=true` enables evaluation session creation and object REST endpoints. The OpenAPI schema is available locally at `/openapi.json`. See [HTTP contract](CONTRACT.md).

## Permissions

All reads require an active board membership. WebSocket access is checked by the private access endpoint, and HTTP mutations require the appropriate current role. Workspace invitations apply to registered accounts. The owner can update a workspace role, and inherited memberships on existing boards will follow that change. Board-level overrides and separate board grants survive removal from a workspace. To revoke all access, also revoke independent board grants and applicable share links. Revoking a link blocks future redemptions. Remove already joined members separately.

## AI configuration

- `DEEPSEEK_API_KEY` configures the worker. It posts to https://api.deepseek.com/chat/completions with model deepseek-flash, thinking disabled, JSON object output, an explicit schema in each prompt and strict Pydantic validation. Only the diagram prompt or the relevant board contents are sent. Never put private information in an AI request.
- `PASCAL_API_KEY` configures FastAPI. The transcription endpoint is https://api.pascalai.tech/v1/audio/transcriptions. The default PASCAL_MODEL is whisper-large-v3-turbo. The API forwards the recording with a generated filename. The browser receives only the transcript.
- The four text features and voice share fixed-minute Redis counters. Limits are 12 submissions per user and 40 across the service. Invalid roles cannot enqueue work. Each text job can attempt at most twice. Outputs are capped at 1,700 tokens for clustering, 1,900 for diagrams, 1,100 for summaries and 1,350 for critiques.

### Spending guard

Set `DEEPSEEK_BUDGET_USD` to the cumulative spending cap for all workers sharing a database. Set `DEEPSEEK_RESERVE_USD` to the minimum balance you want to keep in the provider account. Both must be positive decimal USD amounts with up to nine fractional digits. The worker checks both before contacting DeepSeek and skips inference if it cannot verify the balance.

The PostgreSQL table `deepseek_usage` is independent of boards and survives deletion, process restarts and queue replay. Each attempt first reserves the peak price of one token per input UTF-8 byte plus a 2,048-token allowance and the full output limit. The admission transaction takes a shared advisory lock across workers. After the request it replaces the reservation with the peak-price charge for reported input, cached and output tokens. Failed calls with uncertain usage retain their reservation. The separate time-adjusted estimate uses [DeepSeek pricing](https://api-docs.deepseek.com/quick_start/pricing). Weekday Chinese holidays may be overestimated.

For a server-side report set DATABASE_URL and run `python api/deepseek.py` from the root. Monetary columns ending in nusd are billionths of a dollar. The cap applies to all Mirro workers using the same PostgreSQL database. Keep that ledger intact. A fresh database has no previous spending history. Carry forward the ledger or reduce the new limit before using the same key in another environment. Other applications using the same account can spend independently. Check provider rates before future use. Pascal billing is separate.

## Queue recovery and shared undo

A POST to `/jobs` checks access, persists the request and active document generation, then publishes its UUID to `mirro:ai`. The worker claims one message at a time through consumer group `workers`. A PostgreSQL row lock protects each claim. The process releases that lock before waiting on the model, then rechecks access and board generation. It persists prepared edits before dispatching them to Node. A replay carries the original job UUID, allowing Node to deduplicate CRDT operations. AI critiques insert comments and mark the job completed in one SQL transaction. Shared undo runs on Node through `/ai/undo`.

Attempts have a 95-second timeout and one retry for transient failures. Every 15 seconds, the worker checks pending deliveries with `XPENDING` and uses `XCLAIM` for entries idle at least 120 seconds. It also scans overdue unfinished database rows for lost dispatches. Recovery intervals are thresholds, not a guaranteed deadline, since a busy worker finishes current work before scanning. The browser polls job status. Comments and notifications refresh on WebSocket hints with periodic polling as a fallback.

## Running tests

Use an isolated PostgreSQL database whose name ends in `_test` and a disposable Redis database. Never point integration tests at production. The tests create accounts, boards and documents. Run the following commands from `api/`.

```sh
export DATABASE_URL=postgresql://localhost/mirro_test
export REDIS_URL=redis://127.0.0.1:6379/3
python -m pytest -q
```

The extra pipeline test requires a running local realtime service with its own temporary datastore, plus the corresponding `INTERNAL_SECRET`, `JWT_SECRET`, and `REALTIME_URL` in the test process. Start that service before running the command below.

```sh
MIRRO_TEST_REALTIME=1 python -m pytest -q test_pipeline.py
```

The pipeline uses FastAPI's in-process ASGI test client, a real Redis consumer group, PostgreSQL, the worker's message processor, and HTTP calls to the Node Yjs service. A loopback HTTP server supplies deterministic model and ASR responses. No paid provider calls are made. These checks cover integration contracts, authorization, malformed object payloads, all four AI actions, and undo by an editor other than the requester. Live provider quality and transcription accuracy require a separate live smoke test.
