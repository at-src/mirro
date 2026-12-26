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

- `OPENAI_API_KEY`, `OPENAI_BASE_URL` (default `https://api.openai.com/v1`), `OPENAI_MODEL` (default `gpt-4o-mini`). The selected model must support chat completions with JSON Schema output. Set `OPENAI_RESPONSE_FORMAT=json_object` for JSON-only endpoints with Pydantic validating the payload.
- `PASCAL_API_KEY`, `PASCAL_BASE_URL` (default `https://api.pascalai.tech/v1`), `PASCAL_MODEL` (default `whisper-1`). Audio goes to the configured provider's `/audio/transcriptions` endpoint. Confirm these settings for the provider account before the live demo.
- Neither key belongs in frontend code. Text jobs send selected board content and prompts to the configured text provider. Diagrams use only the prompt. Voice input sends the uploaded recording to the ASR endpoint. A request limit applies across both integrations per user.

## Queue recovery and shared undo

A POST to `/jobs` checks access, persists the request and active document generation, then publishes its UUID to `mirro:ai`. The worker claims one message at a time through consumer group `workers`. A PostgreSQL row lock protects each claim. The process releases that lock before waiting on the model, then rechecks access and board generation. It persists prepared edits before dispatching them to Node. A replay carries the original job UUID, allowing Node to deduplicate CRDT operations. AI critiques insert comments and mark the job completed in one SQL transaction. Shared undo runs on Node through `/ai/undo`.

Attempts have a 95-second timeout and one retry for transient failures. Every 15 seconds, the worker checks pending deliveries with `XPENDING` and uses `XCLAIM` for entries idle at least 120 seconds. It also scans overdue unfinished database rows for lost dispatches. Recovery intervals are thresholds, not a guaranteed deadline, since a busy worker finishes current work before scanning. Job status and comment notifications are available through HTTP polling.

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
