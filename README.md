# Mirro

**[Open Mirro](https://mirro-accio.vercel.app)** · [Architecture](ARCHITECTURE.md) · [Test guide](docs/TESTING.md) · [Performance](docs/PERFORMANCE.md) · [Deployment](docs/DEPLOYMENT.md)

Mirro is a collaborative whiteboard for retrospectives, brainstorming and system design. Teams can sketch together, keep editing offline and ask an AI facilitator to group notes, draw an architecture diagram or turn the board into action items.

**Try undoing an AI diagram after two people have edited it.** Ask Mirro to draw a URL shortener. Move the database and have a teammate rename the cache. When either of you undoes the diagram, Mirro keeps both changed nodes, highlights them and removes the untouched parts. Redo brings the diagram back without another model call.

![A checkout team retrospective with eight sticky notes and four frames in the live Mirro editor](docs/retro.png)

## Try it with two people

1. [Create an account](https://mirro-accio.vercel.app) and choose **Retrospective**. Give the board a name. No email verification or provider key is needed to try the hosted app.
2. Open **Share**, choose **Editor** and open the invitation in a separate browser profile. Register a second account there. Move a note in one window and type in it from the other.
3. Select several sticky notes and open **Facilitator** to group them. Move one of the notes, then use **Shared AI edits** in the other window. Compare this with Ctrl+Z, which tracks your own canvas edits in the current session.
4. Use **Comment** on a note and choose a teammate from the @ menu. Their bell opens the thread on the right object. The menu beside the board title contains version history and exports.

## Feature status

| Area | Available in the live app |
| --- | --- |
| Workspaces and sharing | Organize boards by workspace, invite people by link and manage owner, editor, commenter and viewer permissions. |
| Infinite canvas | Pan and zoom, resize shapes, add notes and text, and connect objects with arrows that follow them as they move. Select several objects to duplicate or move them together. |
| Collaboration | Follow named cursors and live drawing previews. Edit offline and merge changes on reconnect. Undo your own edits independently. |
| History | Save a named version, preview an automatic checkpoint or restore the board as its owner. |
| Discussion | Attach a thread to an object, mention a teammate and open their reply directly from the notification bell. |
| AI facilitator | Group sticky notes into labelled themes, turn a prompt into editable nodes and connectors, and generate a summary with action items. Editors share AI undo and redo. |
| Templates and export | Start from a Retrospective or User journey board. Export the canvas as PNG, SVG or PDF. |

**Bonus features.** Dictate a sticky note, ask for a system design critique that leaves comments on specific objects, or collaborate across two realtime servers connected through Redis Pub/Sub.

<details>
<summary>Canvas shortcuts and the User journey template</summary>

Press **V** to select, **H** to pan, **N** for a sticky, **T** for text, **R** for a rectangle, **O** for an ellipse, **L** for a connector, **F** for a frame or **C** to comment. **0** fits the board. **Escape** leaves a drawing tool. Hold Space and drag to pan temporarily. A two-finger scroll pans. Pinch or Ctrl+scroll zooms around the pointer.

Click with the text tool for a content-sized label or drag to set a wrapping width. Shift+Enter adds a line. Drag a connector endpoint near a shape to attach it, or into open space to detach it.

![A seven-stage mobile booking journey built from the User journey template](docs/journey.png)

</details>

## Test logins and evaluation API

For a manual test, choose **Create account** and use a password of at least eight characters. For automated testing, the hosted assessment build has `ENABLE_EVAL=true`. Each session creates a separate board with four role credentials. Keep the tokens private.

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

Generate three independent values with `openssl rand -hex 32` or a password manager. Put one each in `POSTGRES_PASSWORD`, `INTERNAL_SECRET` and `JWT_SECRET`. Keep provider keys empty for ordinary editing. For AI, set the DeepSeek key, spending cap and balance reserve in your private `.env`. Speech uses a separate PascalAI key. See [all settings](.env.example) and [native setup and HTTPS deployment](docs/DEPLOYMENT.md).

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

## Tested on the live board

Six separate Chrome browsers edited the same board. After synchronization, the test exported an SVG from each browser and compared every label. All six matched. When the owner pressed Undo, the other five editors' changes stayed on the board.

| Production test | Measured result |
| --- | --- |
| 2,000 objects, three fresh browser contexts and three reloads | **959 ms** median time to display the board and **506 ms** median reload in the completed benchmark |
| Edit visible to another collaborator, 50 samples | **68 ms** median and **81 ms** p95 |
| Ten editors creating objects concurrently | **150** acknowledged creates, **80** per second |
| Offline reconciliation | All five disconnected branches merged on reconnect |

### How I sped up board startup

While profiling a 2,000-object board, I noticed that the editor code and board metadata were ready more than 300 ms before the browser started connecting to the realtime server. React was waiting for the account check before using the preloaded editor.

I [changed the startup sequence](https://github.com/at-src/mirro/commit/8c3b4d3) so the browser prepares the editor and checks IndexedDB while authentication runs. The server still checks access before sending board data. I also deferred offline asset downloads until the canvas mounted.

In the local cold-start tests, the two earlier loads took **2,331 ms and 2,646 ms**. After the changes, the same test took **954 ms and 873 ms**. Each run used a fresh browser context after restarting PostgreSQL and both realtime replicas.

[Run the tests](docs/TESTING.md) · [See the measurements and methodology](docs/PERFORMANCE.md) · [View CI results](https://github.com/at-src/mirro/actions)

## AI usage log

| Where | Use | How it was checked |
| --- | --- | --- |
| Development | I used OpenAI Codex extensively for implementation, automated tests, debugging, release scripts and documentation. I used ChatGPT and Claude for planning, review and test ideas. | I exercised the product manually and reported issues. Regression tests cover the resulting fixes, including connector geometry, shared undo and missing mention alerts. |
| Facilitator | DeepSeek Flash returns JSON for clustering, diagrams, summaries and critiques. Thinking mode is disabled. | Pydantic checks the result. The application assigns IDs and layout, validates references and checks permission again before applying edits. |
| Voice | PascalAI transcribes a short recording. The browser inserts its transcript as an editable sticky. | A browser test uses a known audio sample and checks the sticky in a second session. |

[Provider runs and token counts](docs/providers.md) · [Worker recovery and spend controls](docs/worker.md) · [Code walkthrough](docs/walkthrough.md)

## License

[MIT](LICENSE) covers Mirro’s original code. See [third-party notices](THIRD_PARTY_NOTICES.md) for libraries, fonts, icons and service terms.
