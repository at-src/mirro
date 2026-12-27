# Mirro

**[Open Mirro](https://mirro-accio.vercel.app)** · [Architecture](ARCHITECTURE.md) · [Test guide](docs/TESTING.md) · [Performance](docs/PERFORMANCE.md) · [Deployment](docs/DEPLOYMENT.md)

Mirro is a shared whiteboard for retrospectives, planning and system design. You can sketch a service, discuss a particular connection and turn the discussion into action items without leaving the board. If someone loses their connection, they can keep editing a board they have already opened.

The part I cared most about was what happens **after** the AI draws something. Suppose it draws a URL shortener. You move the database and a teammate renames the cache. Either editor can undo the diagram. Mirro keeps both changed nodes, explains what it kept and removes the untouched parts. Redo uses the saved operation without making another model call.

![A checkout team retrospective with eight sticky notes and four frames in the live Mirro editor](docs/retro.png)

## Try it with two people

1. [Create an account](https://mirro-accio.vercel.app) and choose **Retrospective**. Give the board a name. No email verification or provider key is needed to try the hosted app.
2. Open **Share**, choose **Editor** and open the invitation in a separate browser profile. Register a second account there. Move a note in one window and type in it from the other.
3. Select several sticky notes and open **Facilitator** to group them. Move one of the notes, then use **Shared AI edits** in the other window. Compare this with Ctrl+Z, which tracks your own canvas edits in the current session.
4. Use **Comment** on a note and choose a teammate from the @ menu. Their bell opens the thread on the right object. The menu beside the board title contains version history and exports.

Both screenshots on this page are captures of the hosted app with fictional workshop content.

## Feature status

| Area | What works | Important boundary |
| --- | --- | --- |
| Workspaces and boards | Accounts, workspace membership, board roles, invitations and revocation | Revoking a link prevents future joins. Remove existing members separately. |
| Canvas | Pan, zoom, sticky notes, text, rectangles, ellipses, connectors, frames, multi-select, move, resize, copy, undo and redo | Connectors can snap to object boundaries or stay free. |
| Collaboration | Named cursors, live drag previews, simultaneous edits, offline work and reconnect | Only committed geometry enters the document. Online access is needed for discussions and AI. |
| History | Automatic checkpoints, named versions, preview and owner restore | Restoration starts a new generation. Older local work can be downloaded separately. |
| Discussion | Anchored threads, replies, mentions, unread counts and mark all as read | Notifications persist in PostgreSQL. A socket hint refreshes the inbox, with polling as a fallback. |
| Facilitator | Labelled clusters, editable diagrams, summaries with action items and shared undo/redo | A conflicting redo can be refused to protect later edits. |
| Templates and export | Retrospective, User journey, PNG, SVG and PDF | SVG preserves vectors. PDF embeds a raster image. |
| Bonus features | Voice to sticky, design critique as object comments, two realtime replicas with Redis Pub/Sub | Voice uses microphone access. Critique creates discussion records. Both replicas share one host. |

<details>
<summary>Canvas shortcuts and the User journey template</summary>

Press **V** to select, **H** to pan, **N** for a sticky, **T** for text, **R** for a rectangle, **O** for an ellipse, **L** for a connector, **F** for a frame or **C** to comment. **0** fits the board. **Escape** leaves a drawing tool. Hold Space and drag to pan temporarily. A two-finger scroll pans. Pinch or Ctrl+scroll zooms around the pointer.

Click with the text tool for a content-sized label or drag to set a wrapping width. Shift+Enter adds a line. Drag a connector endpoint near a shape to attach it, or into open space to detach it.

![A seven-stage mobile booking journey built from the User journey template](docs/journey.png)

</details>

## Test logins and evaluation API

There is no shared password. For a quick manual test, create a fresh account using **Create account** and a password of at least eight characters. For automated testing, the hosted assessment build has `ENABLE_EVAL=true`. Each session creates a separate board with four temporary role credentials. Treat them as passwords.

| Request | Contract |
| --- | --- |
| `POST /api/eval/session` | No body required. Returns `board_id`, `owner_token`, `editor_token`, `commenter_token` and `viewer_token`. |
| `GET /api/boards/{board_id}/objects` | Returns `{"objects":[...]}`. Each item has `id`, `type`, `x`, `y`, `w`, `h` and `text`. |
| `POST /api/boards/{board_id}/objects` | Accepts `type`, `x`, `y`, `w`, `h` and `text`. Returns `{"id":"..."}`. |
| `PATCH /api/boards/{board_id}/objects/{id}` | Accepts the changed fields. Connected clients see the edit. |

Use `Authorization: Bearer <token>` on all object routes. Types are `sticky`, `rect`, `ellipse`, `text`, `connector` and `frame`. To open a role in an isolated browser, use `/board/{board_id}#token={role_token}` on the same host. Mirro moves the token to tab storage and clears the fragment. Keep these URLs private. [The test guide](docs/TESTING.md) includes a runnable example.

## How it fits together

```mermaid
flowchart LR
  B["React, Konva and Yjs"] <--> I[("IndexedDB")]
  B -->|HTTPS| V["Vercel"]
  V -->|API rewrite| G["Caddy"]
  B <-->|WSS| G
  G --> A["FastAPI"]
  G <--> R["Two Node.js and Yjs replicas"]
  A -->|Board commands| R
  A -->|Job ID| Q["Redis Streams"]
  Q --> W["Python worker"]
  W -->|Validated edits| R
  R <-->|Presence and change hints| P["Redis Pub/Sub"]
  A --> D[("PostgreSQL")]
  W --> D
  R --> D
```

React and TypeScript handle the interface. Vite builds the app. Konva draws the visible area of the canvas. The browser and Node run the same Yjs document model. A note has separate fields for position, colour and text. Concurrent changes to different fields can survive together. Concurrent writes to the same scalar converge to one value. A `Y.Text` stores the label as a sequence.

FastAPI handles accounts, permissions and the HTTP API. The API and worker both send canvas mutations to Node. PostgreSQL serializes commits for one board across replicas, stores incremental Yjs updates and compacts them every 128 commits. Redis carries presence and change hints. A replica that misses a hint can catch up from PostgreSQL.

A separate Python worker runs AI jobs so the API can respond while a model is generating. It checks the input revision where needed, validates structured output, and sends a concrete edit to Node. Node commits the edit and its inverse together. [ARCHITECTURE.md](ARCHITECTURE.md) traces a drag, an offline edit, a restore and an AI undo through the code and data model.

## Run locally

Use Docker with a current Compose v2 plugin. From a fresh checkout, copy the environment template.

```sh
git clone https://github.com/at-src/mirro.git
cd mirro
cp .env.example .env
```

Generate three independent values with `openssl rand -hex 32` or a password manager. Put one each in `POSTGRES_PASSWORD`, `INTERNAL_SECRET` and `JWT_SECRET`. Keep provider keys empty for ordinary editing. The optional AI and speech features require server-side keys. See [all settings](.env.example) and [native setup and HTTPS deployment](docs/DEPLOYMENT.md).

```sh
docker compose config -q
docker compose up --build --wait --wait-timeout 180
docker compose ps
curl -fsS http://localhost/api/health
```

Open [localhost](http://localhost). The API and realtime processes initialize their own tables under PostgreSQL advisory locks. The repository uses explicit startup SQL for upgrades. There is no separate migration command. `docker compose down` stops the stack and keeps named volumes.

## Repository map

| Path | Start here |
| --- | --- |
| [web/src](web/src) | Account boot, dashboard, editor, discussion and facilitator panels |
| [web/src/canvas](web/src/canvas) | Pointer handling, geometry, Yjs bindings, rendering and export |
| [api](api) | FastAPI, SQLAlchemy, permissions, jobs, model validation and worker |
| [realtime/src](realtime/src) | WebSocket protocol, object validation, database transactions, history and AI inverses |
| [tests](tests) and [web/tests](web/tests) | Disposable services, public API checks, browser flows and benchmarks |
| [compose.yaml](compose.yaml), [Caddyfile](web/Caddyfile), [CI](.github/workflows/check.yml) | Service startup, routing and automated checks |

## Verification and performance

The [test guide](docs/TESTING.md) covers individual suites and the isolated release run. Against a disposable evaluation instance, set `BASE_URL` and run `node web/tests/blackbox.mjs` after installing web dependencies. Split hosting also needs `WS_ORIGIN`. The test creates its own accounts and boards.

On 27 December, six Chrome processes edited one hosted board and checked its exported contents after synchronization. A separate ten-editor test measured **68 ms median** and **81 ms p95** for one socket edit to appear at a neighbour over 50 samples.

In a completed production run, the 2,000-object board painted in **837 to 1,598 ms** in three fresh contexts and **376 to 525 ms** on reload. An earlier run timed out on its second fresh navigation. Results vary with the browser, network and server load. [Measurements and failed trials](docs/PERFORMANCE.md) explain the timing boundaries.

## AI usage log

| Where | Use | How it was checked |
| --- | --- | --- |
| Development | I used OpenAI Codex extensively for implementation, automated tests, debugging, release scripts and documentation. I used ChatGPT and Claude for planning, review and test ideas. | I exercised the product manually and reported issues. Regression tests cover the resulting fixes, including connector geometry, shared undo and missing mention alerts. |
| Facilitator | DeepSeek Flash returns JSON for clustering, diagrams, summaries and critiques. Thinking mode is disabled. | Pydantic checks the result. The application assigns IDs and layout, validates references and checks permission again before applying edits. |
| Voice | PascalAI transcribes a short recording. The browser inserts its transcript as an editable sticky. | A browser test uses a known audio sample and checks the sticky in a second session. |

[Provider runs and token counts](docs/providers.md) · [Worker recovery and spend controls](docs/worker.md) · [Code walkthrough](docs/walkthrough.md)

## Limits and next steps

The two realtime processes share a single host with storage. A host outage affects both. Browser storage eviction can discard unsynced edits. Saved versions retain complete documents, so long-lived boards need a retention policy. Provider availability, rate limits and the aggregate spending cap can stop new AI jobs. My first follow-up would be to trace slow first visits across the network, board bootstrap and first paint.

## License

[MIT](LICENSE) covers Mirro’s original code. See [third-party notices](THIRD_PARTY_NOTICES.md) for libraries, fonts, icons and service terms.
