# AI worker delivery and recovery

FastAPI stores each request in PostgreSQL before it publishes a job ID to the Redis stream `mirro:ai`. The consumer group is `workers`. The worker sends validated edits through the realtime service's Yjs transaction path. Only critique comments are written directly to the application database.

## Request identity

Supply a fresh `Idempotency-Key` header for each deliberate POST to `/api/boards/{board_id}/jobs`. Reuse the same key and body on network retry. The API derives the job UUID from the user, board and key. It checks permission even on replay. A matching request returns its existing job, a changed payload returns HTTP 409, and simultaneous first submissions converge on one PostgreSQL primary key. Omitting the header creates a new job on every request. Do not reuse an old key to request another edit after a board restore.

Redis checks the per-user and service-wide counters atomically for both text jobs and voice transcription. The current fixed-minute limits are 12 per user and 40 per service. A rejected request does not increment the shared count. A replay found before admission skips quota. Simultaneous first submissions may both pass through the limiter before their database inserts race.

## What happens after a failure

| Interruption | Recovery |
|---|---|
| Database insert committed, stream publish lost | The worker republishes queued rows older than 15 seconds when the stream is empty, or 120 seconds during sustained traffic. |
| Consumer exits after reading | XPENDING and XCLAIM recover deliveries idle for 120 seconds. A row lock guards claiming. Only the current attempt can advance the job. |
| Paid request may have reached the provider, but no usable receipt was committed | Keep the full reservation. Block another paid request for that job. A human can decide whether to submit a new job. |
| Provider explicitly throttles the request | Permit one automatic retry after HTTP 429. The first reservation remains charged to the local cap when usage is unknown. |
| Worker exits after recording a usable model result | Usage and a bounded response cache commit together. Reuse the output only for matching inputs and generation. No second payment request is needed. |
| Realtime commits but its response is lost | Query the operation log by job UUID. If absent and an attempt remains, validate the inputs again and replay the saved mutation. Node deduplicates under its board lock. |
| Last attempt loses its reply or the worker dies after the edit commits | Reconcile the saved operation ID against the current generation. Record completion if present. Leave delivery pending if the lookup is unavailable. No third inference or edit is submitted. |
| A critique is interrupted | Its comment inserts and completion flag share one SQL transaction. Membership is checked inside the transaction. |
| Worker exits after marking completion but before acknowledgement | Redelivery observes a terminal row. ACK and deletion run together in Redis. |

The worker handles one job at a time. Multiple processes can consume the stream. Each job has at most two attempts, with a 95-second timeout per attempt. Recovery scans run between work items at roughly 15-second intervals. The lease is an eligibility threshold, not a guaranteed recovery deadline. On Linux the worker stops taking work on SIGTERM and lets its current attempt finish. A forced termination relies on the same pending-entry recovery.

After two interrupted attempts a job can be marked failed even if Node applied the edit during the final attempt. Inspect the operation log before submitting another job. A worker cannot atomically commit across the provider, Redis, PostgreSQL and realtime HTTP service.

## Stale inputs and spending

The worker sorts inputs by stable object ID before assigning model indices. It fingerprints the selected source objects, compares them after inference and again before replay, and checks membership and board generation. The realtime server also verifies the last observed revision while applying a cluster or summary. Prompt-only diagrams do not depend on board content and still require a matching generation. Critiques check the object snapshot before their SQL transaction. A simultaneous deletion between that read and the comment commit can leave a reference to a removed object.

PostgreSQL serializes budget admission across all workers sharing its ledger. Reservations include peak-price input, a framing allowance and the full output allowance. Unknown usage retains the reservation. Settlements that raced the balance check are counted conservatively. The cap and balance reserve cannot constrain charges from other applications or correct stale data returned by the provider. Keep the ledger when moving environments. Voice provider billing is separate.

The temporary model response cache is limited to 64,000 bytes per job. Preparing canvas mutations replaces the raw response. A terminal transition removes both the cache and prepared mutations. Interrupted jobs retain that data until recovery. Original prompts and public job results remain in the board's job history until board deletion. The spend ledger contains counts, charges and billing metadata independent of board lifetime.

## Health probe

Run `python worker.py --health` inside the worker container. It checks a local heartbeat, PostgreSQL connectivity and the Redis consumer group. The heartbeat expires after 125 seconds. Each replica needs its own writable temporary directory, as in Compose. The probe does not call a paid provider or publish any work.

## Reproduce the tests

Use an isolated local PostgreSQL database ending in `_test` and a disposable Redis database. Set `DATABASE_URL` and `REDIS_URL`, then run these from `api/` with its Python 3.12 dependencies installed.

```sh
python -m pytest -q test_worker.py test_spend.py test_recovery.py
python -m pytest -q test_recovery.py::test_worker_kill_and_reclaim
```

The kill test starts a separate Python worker, waits for the model receipt to commit, terminates only that child, advances the Redis and PostgreSQL lease clocks, and launches a replacement worker. It checks one inference, one usage receipt, one edit, two claims and an empty stream. The test uses real PostgreSQL and Redis with a unique stream and loopback HTTP fixtures for inference and realtime. The separate `test_pipeline.py` test covers integration with a real local Node process.
