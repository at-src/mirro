# Mirro architecture

Suppose one editor drags a sticky note while another types in it offline. A third person changes its colour through the object API. All three edits should survive. Mirro gives each property its own place in a Yjs document, then uses PostgreSQL to keep a durable record of the changes accepted by either realtime server.

## Service boundaries

```mermaid
flowchart TB
    B["Browser · React, Konva, Yjs"] <--> I[("IndexedDB")]
    B -->|App and HTTPS API| V["Vercel"]
    subgraph host["One EC2 host · Docker Compose"]
        G["Caddy"] -->|/api| A["FastAPI"]
        G <-->|/ws| R["Node.js + Yjs · two replicas"]
        A -->|Board commands| R
        R -->|Check access| A
        A -->|Queue job ID| D[("Redis")]
        D -->|Streams| W["Python worker"]
        R <-->|Pub/Sub| D
        W -->|Apply edit| R
        A --> P[("PostgreSQL")]
        R --> P
        W --> P
    end
    V -->|API rewrite| G
    B <-->|Secure WebSocket| G
    A -->|Audio| S["PascalAI"]
    W -->|Structured generation| M["DeepSeek"]
```

The live frontend uses a [Vercel rewrite](web/vercel.json) for same-origin API requests. [Vite](web/vite.config.ts) derives the secure WebSocket origin from the same gateway address. With [Compose alone](compose.yaml), Caddy also serves the static app. [Caddy](web/Caddyfile) round-robins **new connections** between the two replicas, blocks public access to `/internal/*` and filters socket tokens from its logs.

FastAPI owns accounts, permissions, discussions and jobs. Node runs the same Yjs implementation as the browser. Both [the object API](api/bridge.py) and [the worker](api/worker.py) send commands to Node over authenticated internal HTTP. Writes from all three sources meet in [`Store.run`](realtime/src/store.ts). The Python services never maintain a separate collection of canvas objects.

## Data model

The live document has one root map named `objects`. A key is a stable object ID. Its value is a nested `Y.Map` containing the object's type, coordinates, dimensions, style and a `Y.Text` for its label. Connectors may store endpoint IDs and attachment angles. The renderer computes the endpoints from current shape geometry. A frame drag picks up objects by their centre at pointer-down, using the visible text centre for labels. A stored `frameId` also lets generated layouts associate a note or summary with its frame.

PostgreSQL stores application records and binary Yjs state in separate tables.

| Tables | Relationship and purpose |
| --- | --- |
| `users`, `workspaces`, `workspace_members` | A workspace has an owner and a role per member. |
| `boards`, `board_members`, `board_shares` | Each board belongs to one workspace. A user has one effective role per board. The `inherited` flag distinguishes workspace grants from explicit board grants. A share row stores a token hash and a role. |
| `rt_boards`, `rt_updates` | One state row per initialized board holds the generation, sequence, checkpoint and snapshot. Each later delta has a unique `(board_id, seq)`. |
| `rt_versions` | A version has its own ID, board, name, timestamp and complete encoded document. |
| `ai_jobs`, `deepseek_usage` | Jobs record the requester, board, inputs, attempts, progress and result. Usage reservations survive deletion of the originating board. |
| `rt_ai` | The key is `(board_id, generation, operation_id)`. Each row holds the inverse edit, base sequence, undo state, transition version and optional redo plan. |
| `comments`, `notifications` | A comment belongs to a board and identifies a canvas object by ID. Replies reference a parent comment. Each notification references a recipient and a comment and has its own read flag. |

[`api/db.py`](api/db.py) creates the application tables and missing cleanup indexes. [`Store.configure`](realtime/src/store.ts) creates the realtime tables, adds history columns and attaches the cascading board foreign key once the API schema exists. Transaction-scoped PostgreSQL advisory locks serialize concurrent starts within each schema initializer. Schema changes to existing installations need explicit upgrade SQL.

## How an edit travels

1. The [canvas](web/src/canvas/index.tsx) renders the drag locally. Other clients see throttled preview geometry via Yjs awareness. On release, the browser writes the final position in a Yjs transaction. The preview never enters history.
2. [The socket server](realtime/src/server.ts) confirms write access. Each process queues work per board. Inside a database transaction, `Store.execute` locks the board row with `SELECT ... FOR UPDATE` and brings its cached document up to the committed sequence.
3. [`applyBrowserUpdate`](realtime/src/document.ts) applies the bytes, inspects the document root and validates the objects touched by the transaction. The store records the new delta or checkpoint and advances the sequence. A failed transaction discards any speculative changes in the cache. If an update lacks earlier dependencies, the server requests a fresh diff.
4. After commit the writer broadcasts to local sockets and publishes the board ID, generation and sequence through Redis. The other replica reads missing changes from PostgreSQL and updates its clients. An active room also checks PostgreSQL every three seconds, so missing a Pub/Sub message delays convergence without losing the committed edit.

The row lock orders database operations across replicas. **Yjs resolves concurrent edits.** In the sticky note example, changes to `x`, `y`, `text` and `color` can coexist. If both people pick a colour at the same time, Yjs deterministically chooses one value. Server arrival time alone cannot predict it. Text editing preserves the common prefix and suffix, changing only the middle of the shared sequence. Concurrent insertions can both survive, though two people replacing the same phrase may still need to edit the merged wording.

The browser's [`Y.UndoManager`](web/src/canvas/shared.tsx) tracks local transactions with a null origin. Gesture boundaries separate undo steps. Remote and IndexedDB updates have their own origins. Undo generates another synced edit. This personal undo stack lasts for the current editor session.

## Loading, offline work and restore

[`openBoard`](web/src/main.tsx) starts loading the editor, board metadata and state in parallel. A new browser can receive a snapshot of up to 1 MiB and a complete update tail of up to 512 KiB with its state response. For larger histories, the socket handles synchronization. A returning browser can start with its IndexedDB copy. Both paths still exchange Yjs state vectors to find missing updates.

[`Editor.tsx`](web/src/Editor.tsx) partitions IndexedDB by user, board and generation. Previously opened boards can use cached metadata and the installed app shell during a network outage. An offline edit can be visible locally before the server has accepted it. Browser storage eviction or clearing site data can lose unsynced work. Comments, sharing and AI require connectivity.

Every 128 committed updates, the realtime service encodes the current document, saves an automatic version and removes the covered deltas in the same transaction. For example, at sequence 135 with checkpoint 128, a cold replica loads the snapshot and replays seven updates. A replica behind the checkpoint also reloads the snapshot. Compaction bounds the active update log. Retained historical versions still consume space.

An owner restoring a version first saves the current document as **Before restore**. The transaction installs the chosen snapshot, clears the tail, increments the generation and resets both sequence and checkpoint to zero. Old sockets close with code `4409`. The browser opens a fresh partition and can offer the previous local copy as a JSON download. Automatically replaying pre-restore edits would undo the owner's decision. Restore affects canvas state only. Membership, comments and job records have separate lifetimes.

## Access and discussions

[FastAPI](api/security.py) verifies Argon2 password hashes and issues seven-day signed bearer tokens. The token identifies a user. Current membership determines what they can do.

| Board role | Permissions added at this level |
| --- | --- |
| Viewer | Read the board, comments and versions, and share cursor presence. |
| Commenter | Post comments, replies and mentions. |
| Editor | Change objects, rename the board, save versions, run the facilitator and undo or redo shared AI edits. |
| Owner | Manage members and share links, delete the board and restore history. |

[Redeeming a link](api/accounts.py) grants board membership. Revocation stops future joins. Removing an existing member requires a separate action. Node checks access through FastAPI on connection, on each incoming document write and every 15 seconds. Both sync step 2 and update frames can carry writes, so either closes a read-only socket with `4403`. A revoked reader may remain connected until the next check.

[Discussion writes](api/discussions.py) verify the object, recheck membership and commit the comment and recipient notifications together. Selected user IDs disambiguate identical names. The API combines reply and mention recipients and skips the sender. Redis relays refresh hints to sockets. Clients fetch the actual content through permission-checked HTTP and poll as a fallback. An object ID is a logical reference into Yjs, so deleting a shape does not cascade through discussion history.

## AI jobs and shared undo

1. [FastAPI](api/facilitation.py) checks edit permission and rate limits, stores the request with the board generation and sends the job ID to a Redis Stream. The facilitator polls for progress.
2. [The worker](api/worker.py) claims a job under a row lock. It sends the diagram prompt or bounded, indexed board content to [DeepSeek](api/deepseek.py). [Pydantic schemas and layout code](api/plans.py) turn the response into labelled frames and sticky moves, editable nodes and edges, or a summary frame with action items. Mirro assigns IDs and geometry.
3. The worker checks permissions, generation and a fingerprint of the source objects again. Clustering and summary also pass the latest checked revision to Node. A prompt-only diagram can be added alongside unrelated concurrent work. The worker saves the prepared edit before sending it.
4. [Node](realtime/src/routes.ts) deduplicates by job ID within the board generation. It commits the document change and its inverse together. If the response is lost, a replacement worker can discover the operation and finish the job without applying the edit twice.

Redis Streams can deliver a job more than once. The worker reclaims pending messages after a 120-second lease and checks PostgreSQL for overdue requests, including a job whose initial queue publish failed. It also reserves an upper bound on inference cost before calling the provider. An ambiguous provider timeout can leave that reservation in place. This limits accidental repeat charges at the cost of some unused budget.

**Shared undo is a new board transaction.** Suppose the facilitator draws four nodes and an editor renames one. [`undoEdit`](realtime/src/document.ts) compares the nested map identity and current values with the recorded output. It retains the renamed node, removes untouched generated objects and protects endpoints needed by surviving connectors. For an existing sticky, it reverts only fields that still match the generated layout. If another cluster moved the same sticky, `rebaseUndo` accounts for the later operation. A value changed and then returned to its original AI value is indistinguishable from an untouched value.

Redo reuses saved data and checks identities and affected fields before replay. A conflict can return HTTP 409. No model call is needed. The editor ignores older or duplicate receipts using the operation version. Changes still synchronize even if a transient toast is missed.

Design critique writes object comments and job completion in a single SQL transaction. Voice input takes a separate route. The [recorder](web/src/Panels.tsx) sends audio to FastAPI, which calls PascalAI and returns text. The browser creates a regular sticky with personal undo.

## Engineering trade-offs

**Rendering.** The [renderer](web/src/canvas/render.ts) draws the board through one custom Konva shape. On each pan it checks object bounds and skips drawing outside a padded viewport. That keeps the geometry pass linear and avoids maintaining a second spatial index through remote edits. The same drawing code produces SVG paths and the raster images used for PNG and PDF.

**Concurrency.** Two realtime replicas handle connections on one EC2 host. Different boards commit independently. For a single board, a PostgreSQL row lock orders writes from both replicas so a checkpoint and its update tail always agree. This trades parallel writes to the same board for a single durable commit order.

**Delivery.** Cursor positions change constantly, so a fresh presence update replaces the previous one. Board edits need a durable record. Redis Pub/Sub tells peers when to look for updates, while PostgreSQL lets each replica recover from its last sequence. AI jobs use Redis Streams because a replacement worker needs to claim unfinished work.
