# A tour of Mirro in two browsers

Use two browser profiles and a disposable board. The same pair of users can demonstrate how access, collaboration, history and the AI facilitator fit together.

## 1. Share a board

Create a retrospective and invite the second user as a commenter. Attach a comment to a sticky note. Promote the second user to editor so both people can change the canvas.

[FastAPI](../api/security.py) uses a signed token to identify the account and looks up its current board membership. The [socket server](../realtime/src/server.ts) checks access on connection and before accepting document changes. A commenter can post through the discussion endpoint while the server protects the canvas from writes.

## 2. Edit the same note

Drag a note in the first browser and edit its text in the second. During the drag, the second browser sees a preview delivered through Yjs awareness. Releasing the mouse commits the final coordinates in one transaction.

The [document model](../realtime/src/document.ts) gives each object its own `Y.Map`. Movement updates coordinates and typing modifies a `Y.Text`. Both changes survive because they touch different fields. If the two editors choose different colours concurrently, Yjs resolves the competing assignments deterministically.

Press Ctrl+Z in the first window. The note returns to its previous position with the other editor’s text intact. The [personal undo manager](../web/src/canvas/shared.tsx) tracks local transaction origins.

## 3. Disconnect and restore

Save a named version. Take the second browser offline, change a note and move another object in the online browser. Reconnect and compare the two canvases. IndexedDB holds the local document and Yjs state vectors identify the missing updates.

Restore the named version as the owner. [The store](../realtime/src/store.ts) saves the pre-restore state and advances the generation. Both browsers open the restored board. The earlier local copy stays available separately, so an old client cannot overwrite the restore.

## 4. Reverse an AI edit together

Ask the facilitator to draw a URL shortener. Rename a node in the second browser and undo the AI operation in the first. Both editors see the renamed node highlighted. Redo restores the other objects using their saved IDs.

[The worker](../api/worker.py) consumes a Redis Streams job and [validates the model output](../api/plans.py) before sending the edit to Node. The realtime service commits the edit and its inverse together. Shared undo compares the current state with that saved result to preserve later changes.

## 5. Follow a change across replicas

Caddy distributes WebSocket connections across two Node processes. A PostgreSQL row lock serializes commits to one board. After commit, Redis Pub/Sub tells the other process which sequence to fetch. A periodic database check also brings active rooms up to date. Notifications use a similar pattern. The socket signals a change and the client retrieves the inbox through an authenticated request.

See the [architecture and trade-offs](../ARCHITECTURE.md), [live provider results](providers.md) and [performance measurements](PERFORMANCE.md).
