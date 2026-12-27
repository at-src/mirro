# Twenty-minute walkthrough

Keep two accounts open in separate browser profiles. Start on the board, then trace each action through the code. Use a disposable board for restore.

## Minutes 0–3 · access

Create a workspace and a retro board. Share it with a commenter. In `api/accounts.py`, a workspace membership supplies an inherited board grant. A board-specific grant can override it. A share link is redeemed after sign-in. Its database entry stores a hash. Removing a link prevents new redemptions. Remove an existing grant separately.

In `api/security.py`, a bearer token identifies the account. The role comes from a current database query. In `realtime/src/server.ts`, the socket authenticates through a private API, checks document writes and periodically rechecks the role. Both sync step two and update messages can carry mutations. Read-only clients can request sync and send awareness. Comments use a separate HTTP permission check.

During a drag, the editor sends geometry alongside the cursor through Yjs awareness about every 45 ms. The server relays preview shapes only from owners and editors. Each viewer draws a translucent outline using their own camera. A selection larger than twelve shapes travels as one bounding box. The preview carries no text, creates no history entry and disappears on cancellation or disconnect. Releasing the mouse commits the final geometry in one document transaction.

## Minutes 3–7 · collaboration

Draw a sticky, move it from one account and edit the text from another. Browser and Node share one Yjs document format. The top-level objects map contains one Y.Map per ID. Moving changes coordinates. Typing changes a Y.Text. Concurrent operations on separate keys survive. Concurrent assignments to one scalar converge to one deterministic value using Yjs conflict ordering. Don't promise that every competing color is preserved or that the wall-clock latest edit wins.

Trace a REST POST in `api/bridge.py` through `realtime/src/routes.ts` to `document.ts`. The same document receives browser and server edits. A local editor can render optimistically before a server commit. Presence is transient. Y.UndoManager tracks local origins so a collaborator's action does not become your next ordinary undo.

## Minutes 7–11 · persistence

Take a named checkpoint. Disconnect one client, edit, change another object online and reconnect. IndexedDB persists each user, board and generation separately. Yjs requests missing state on reconnection. In `store.ts`, a board-level queue and PostgreSQL lock serialize updates from the two replicas. Each catches up from the committed sequence. Redis tells peers a newer sequence is available. A periodic refresh covers missed notifications. Different boards can proceed independently.

Every 128 updates, replace the snapshot and remove covered increments transactionally. Loading applies the snapshot and the tail. Restore saves the prior state and advances a generation. A stale connection closes with code 4409. The editor can export the previous local copy as JSON. This intentionally avoids merging an old branch into a restored board. The history table grows over time.

## Minutes 11–15 · AI

Select two stickies, cluster them, then undo from the other editor. Generate a diagram and edit one of its labels. Run a summary. Inspect `api/plans.py` and `api/worker.py`. The model returns typed intent. Local Python code validates the response and chooses IDs, placement and connector references. PostgreSQL stores a durable job record. Redis Streams hands the job to a worker and keeps unacknowledged messages pending. Recovery may repeat work. The job ID deduplicates the board mutation in PostgreSQL. A model call itself can still be repeated.

Remote AI transactions do not automatically enter client undo stacks. The Facilitator panel lists shared operations. A reversal restores only matching fields and removes unchanged generated objects. A changed value later set back to its AI value is indistinguishable from an untouched field. A critique creates ordinary anchored discussion messages.

## Minutes 15–18 · performance and verification

Open [the measured benchmark](PERFORMANCE.md). Explain warm server versus fresh browser and how viewport culling limits draw work. Reproduce the six-account test with `web/tests/live.mjs`. Inspect the assertion that the server cannot see an offline change until reconnect. Explain why killing a replica on one host cannot demonstrate host-level redundancy.

## Minutes 18–20 · trade-offs

The browser and Node share Yjs. Python owns accounts, authorization, integrations and asynchronous processing. Redis Pub/Sub trades durable delivery for latency. PostgreSQL covers missed document events. Redis Streams handles retryable work. The two containers share a database and an EC2 host in the proposed deployment. The REST bridge targets the first realtime container, so REST edits can pause during its restart. A single busy board is limited by its PostgreSQL lock. Notification polling adds a short delay. Show actual provider and live test results separately from fixture results.
