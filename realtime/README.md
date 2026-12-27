# Mirro realtime service

This Node.js process owns the board's Yjs state. The browser uses y-websocket over `/ws/{board_id}?token=...&generation=1`. Only the gateway's WebSocket route should be public. FastAPI calls the HTTP routes under `/internal/boards/{board_id}` with `X-Internal-Secret`. Keep query strings out of access logs because they carry bearer tokens.

## Run

From this directory, install with `npm ci` and set these environment variables.

| Variable | Value |
|---|---|
| DATABASE_URL | PostgreSQL URI with permission to initialize the rt_ tables |
| REDIS_URL | Redis URI, defaults to redis://127.0.0.1:6379 |
| API_URL | FastAPI base URL without /api, defaults to http://127.0.0.1:8000 |
| INTERNAL_SECRET | Private shared credential also configured in FastAPI |
| PORT | HTTP and WebSocket port, defaults to 4000 |

Run `npm run dev` locally, or `npm run build` and `npm start` for the compiled service. `GET /health` returns the running process's instance UUID. It is a liveness check.

## Walk an edit through the system

1. A browser shares a nested Y.Map per object. Changes to different keys can merge independently. Concurrent writes to the same scalar key converge on a deterministic winner according to Yjs ordering. Text uses Y.Text so concurrent character insertions can coexist.
2. The socket verifies its token and role against FastAPI on connect, every incoming document write and every 15 seconds. Viewers and commenters may send awareness and request a read sync. Sending a sync step 2 or update frame from either role closes the connection with code 4403. Both frames can carry mutations. Names are sourced from authenticated identity. A role revocation can take up to a heartbeat to stop an existing reader. A temporary failure to contact FastAPI closes the socket with a retryable error.
3. `src/store.ts` queues work per board in each process. Each transaction also locks the PostgreSQL board row, reads its generation and sequence number, and catches up on missing changes. This serializes persistence across replicas without a global board lock. A single busy board can still bottleneck at this lock.
4. Browser updates, object API commands and AI operations all mutate the cached document under this transaction. A new Yjs update is appended to `rt_updates` and the sequence is advanced before commit. Failed transactions discard speculative in-memory state. Only committed changes are broadcast. A local browser edit can be visible on screen before it reaches the service.
5. The writer advertises the board, generation and sequence via Redis Pub/Sub. The channel includes the logical Redis DB because Pub/Sub would otherwise cross them. Other replicas coalesce notifications and fetch the committed deltas from PostgreSQL. A periodic three-second reconciliation for active rooms recovers missed signals. Presence goes directly over Redis and expires independently.
6. Every 128 document updates, the transaction writes an encoded snapshot, creates an automatic historical version and removes the covered deltas. Starting from a snapshot plus the remaining tail reconstructs the document. Historical snapshots are retained, so version storage still grows.
7. Restoring archives the current state, installs the chosen snapshot, increments the generation and resets the update sequence. Peers using the old generation receive code 4409 and must reconnect using the new generation. This fences stale offline updates at the server.
8. A shared AI operation and its inverse are persisted in the same transaction as the document edit. Job IDs are unique per board generation. Undo checks each object's Yjs map identity to avoid affecting shapes recreated with a reused ID. It removes unmodified generated objects and restores each affected field only if its value still matches the AI output. This compare-by-value rule cannot distinguish a field that someone changed and subsequently returned to its original AI value. Ordinary per-user undo is managed on the client.

### Shared undo and redo

An undo records which generated IDs it removed, which survived, and the specific fields it reverted. Redo uses those records and the saved AI output. It never queues a model request. Under the same board lock it checks identities and affected fields before applying any changes. If someone has taken a deleted ID, replaced a retained shape or changed a field redo needs, the request fails with HTTP 409. Recreated objects retain their external IDs but acquire new Yjs map identities. The next undo uses those new identities and the original AI values.

The startup migration adds `rt_ai.version` and a nullable `rt_ai.replay` plan. A legacy undo has no safe record of which deletions were human, so it stays in history without redo. Completely deleted output and an older cluster already superseded by another layout also have no safe replay. A version number fences delayed requests from previous undo cycles. The sidebar checks the live generated objects to avoid displaying a deleted result.

After commit, the initiating HTTP request and connected clients receive the same undo result. It lists edited objects separately from unchanged endpoints retained for a surviving connector. The server derives edits from the stored values, without attributing changes to specific users. A repeated request for an already undone job produces no second event.

Clients opt in with `undoNotices=1`. WebSocket message type 4 carries a length-prefixed JSON string. Only the server can emit it. Redis relays the result alongside the revision hint, and peers receive it after reconciliation. The UI deduplicates by operation ID and version. Feedback is transient, so a disconnected client or an interrupted Redis subscription can miss it. The board changes still reconcile through the normal durable update path.

## Comments and inbox updates

After PostgreSQL commits the comment and its notifications, FastAPI publishes a Redis hint. Connected clients that request `discussionNotices=1` receive WebSocket message type 5 with one byte of flags. Bit 0 refreshes the current board's comments. Bit 1 refreshes the recipient's inbox across all their open boards. No comment text or identifiers travel in the WebSocket hint. The HTTP reads recheck access. Read receipts refresh the recipient's other sessions the same way.

Reconnect and periodic polling recover missed hints. The dashboard polls the inbox every five seconds while active. Background tabs may be throttled by the browser.

## Failure handling and service boundaries

- Each new AI inverse stores the board sequence at application. When two clusters affect the same note, reversing the older one transfers its prior field values to the next active operation under the same board lock. A human edit between clusters stays in the later inverse. The startup migration adds nullable `rt_ai.base_seq` and older records retain timestamp ordering.
- Browsers may send their cached `role` on the WebSocket URL. A mismatch with the authorized role closes the connection with code 4403 so the browser can reload its permissions. Only the API can grant access.

- The service accepts a typed set of canvas fields. Ordinary updates validate touched objects without enumerating the board. An incomplete Yjs update is rolled back and the server requests a new diff from the client. Corrupt shapes are rejected before persistence.
- The internal object listing includes the current generation and revision. AI writes can supply `expected_revision`, checked under the board lock after job deduplication. A delayed model result for a changed document returns HTTP 409. Internal single-object reads let FastAPI verify comment targets without serializing the entire board.
- FastAPI owns the `boards` table. Service startup serializes DDL via an advisory transaction lock. If FastAPI has not initialized yet, the service checks again every three seconds. Once the table exists it attaches a cascading foreign key for board deletion. The constraint leaves orphaned rows from previous versions untouched.
- On shutdown the service stops accepting traffic and drains received WebSocket messages and HTTP requests before closing the pool. A process kill can still interrupt an uncommitted edit. Client recovery depends on retaining offline changes until reconnection.

## Reproduce the checks

`npm test` runs offline merge, concurrent text and AI undo unit tests. For integration and stress tests, set `TEST_DATABASE_URL` to a dedicated PostgreSQL test database with permission to create schemas and `TEST_REDIS_URL` to a local Redis test instance, then run `npm test` again. Each test uses its own randomly named PostgreSQL schema and drops that schema after closing the services.

The integration test uses independent HTTP/WebSocket listeners and document caches in one test process, with real PostgreSQL and Redis and an authorization stub. It checks read-only message rejection, cross-replica cursor and identity delivery, concurrent API operations, job idempotency, restoration, compaction, loading a third replica and ten clients simultaneously inserting objects and editing shared text. Browser UI, FastAPI and deployment checks are separate.

When the web application's dependencies are installed, the suite also launches a separate client process using its exact y-websocket version. This exercises the browser provider's automatic handshake, cross-instance sync and disconnect/edit/reconnect cycle. Set `TEST_IDLE=true` to include a 35-second connection stability check.

The store stress suite interleaves 120 offline batches from twelve independent Yjs documents across three caches backed by PostgreSQL. It checks duplicate handling, repeated compaction, convergence after reconstruction, concurrent restores, stale writes and both API/realtime startup orders. A separate 2,000-object unit test forbids iteration over the full map during a single-object update. This checks algorithm behavior and does not measure browser performance.
