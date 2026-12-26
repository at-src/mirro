# Pre-release audit

This review started at local commit `afe9f24`. The API, realtime and browser reviews used separate reviewers. The integration tests exercised compiled frontend and realtime bundles through the repository Caddyfile with fresh local PostgreSQL and Redis stores. No user credentials or paid inference were needed. The provider fixtures supply deterministic replies to the normal worker and transcription code. This tests application behavior with known replies. It cannot establish the quality or availability of live model responses.

## Rubric and evidence

| Area | Implementation inspected | Regression evidence |
| --- | --- | --- |
| M1 · Auth and permissions · 10 | api/accounts.py, security.py, bridge.py, realtime/src/server.ts | Registration, workspace inheritance, share links, four roles, denied API writes, live downgrade and offline re-grant |
| M2 · Canvas · 15 | web/src/canvas, web/src/Editor.tsx | Standalone tool, drag, resize, connector, frame, undo and redo checks. Six real browser processes also verify that the owner's undo preserves the other writers' edits |
| M3 · Realtime · 20 | realtime/src/document.ts, server.ts, store.ts | Six independent Chrome sessions compare actual SVG labels and verify a named cursor. The public black-box test exercises ten writers, concurrent creates and patches, and five offline branches |
| M4 · Offline and history · 12 | realtime/src/store.ts and web/src/Editor.tsx | Twelve-document merge, snapshot rollover, concurrent restore, stale generations and browser recovery. A disconnected writer downloaded a previous copy containing its unsent note. The restored document excluded it |
| Performance · 8 | web/tests/benchmark.mjs and web/src/canvas | Mixed 2,000-object board with fresh contexts, warm reloads and pan measurements. See the run notes below |
| M5 · Comments · 5 | api/discussions.py and web/src/Panels.tsx | Commenter posts an anchored mention. The owner follows the notification and replies. Viewer writes are rejected |
| M6 · AI · 20 | api/facilitation.py, worker.py, deepseek.py, plans.py and realtime/src/document.ts | Cluster, diagram and summary using local fixtures. Browser checks assert intermediate progress, native objects, connector endpoints, shared undo and later human changes. Reordered overlapping operations also have direct Yjs tests |
| Engineering · 10 | tests/run_release.py, Dockerfiles, compose.yaml, web/Caddyfile and CI | Builds, public contract tests, worker kill/reclaim and native gateway checks. Container and public deployment checks remain open |
| G1 and G2 | web/src/canvas/render.ts and model.ts | Both templates exercised. SVG contents compared against all six writers. PNG signature and dimensions and PDF header, image and trailer checked. No claim of pixel-perfect export or physical display frame rate |
| Bonuses | api/worker.py, facilitation.py and realtime/src/server.ts | Object-anchored critique, recorded browser audio through the transcription route, and two realtime processes sharing Redis. AI and speech providers were simulated in this audit |

## Defects and fixes

- Undoing an earlier cluster could roll back newer positioning and a later undo could revive deleted frame references. The store now records the sequence of each operation and adjusts affected later inverses under the same board lock. The tests cover all six undo orders for three overlapping operations. Human changes are compared by field. A change back to the exact original AI value remains indistinguishable from an untouched value.
- An editor who lost write access while disconnected could retain local drafts that looked synchronized and could later replay them. The socket verifies a supplied role hint against current server membership. The client switches its IndexedDB partition and offers the rejected draft as a separate JSON download. Membership remains the authority on the server.
- Browser updates could carry rich content outside the plain text contract. Invalid Unicode and NULs could also cause inconsistent serialization. Validation now covers these inputs and in-place type changes.
- An AI submission could outlast a permission change during the state lookup. The API now checks membership again inside the admission transaction. Invalid prompt and provider data receive controlled errors.
- A worker losing confirmation of the final attempt could report a committed edit as failed. It now looks up the operation before settling the job without another provider invocation. An unavailable lookup leaves the delivery pending. See [worker recovery](worker.md).
- The frontend now saves a board title changed back to its original value, releases microphone tracks if recorder initialization fails, supports IDs without randomUUID, bounds text input, and lets text areas and toolbars handle scrolling.

## Test results and timing

The isolated suites passed 41 Python and 20 realtime tests. Starlette emitted a TestClient deprecation warning. The standalone canvas test initially timed out waiting for the browser load event after resetting its fixture. It now waits for DOM content and the mounted canvas and verifies an empty document before exercising concurrent edits. The rerun passed.

The ten-editor run accepted 150 POSTs at about 55 creates/s. Five writers also patched disjoint fields on one object. Ten clients then wrote the same scalar, inserted text at the same position and created independent notes. All peers agreed on one submitted scalar and retained all ten insertions. Across 50 edit-to-neighbor samples the median was 37.75 ms, p95 was 132.15 ms and p99 was 286.63 ms. This is a local sample under varying host load. The test verified the contents of an automatic checkpoint history listing and a saved version preview, stopped Redis, killed each replica and restarted the isolated PostgreSQL service. All expected objects survived.

After a five-second assertion timeout during a six-client restore test, the test was changed to compare the very first successful read after all six rejoined. It fails immediately on mismatched data. One matching response took 2,796 ms. A simultaneous reconnect can still be slow. This measurement concerns an API read after restore, separate from initial canvas painting.

The first cold 2,000-object run at 14:08 UTC reached draw in 1,388 ms and the after-paint marker in 2,331 ms. A second cold run at 14:14 UTC reached 2,186 and 2,646 ms after deferring offline precaching and overlapping the first connection with new local storage creation. Both exceeded the target. Metadata and bundle completion consistently preceded the socket start by over 300 ms. The editor now subscribes to the preloaded bundle while account verification is pending. Earlier measurements in [the benchmark](benchmark.md) use different revisions.

The revised production bundle passed the six-browser checks and the first matching read after the six clients rejoined took 23 ms. A fresh browser on cold replicas at 14:17 UTC received the board state by 246 ms and began the WebSocket connection at 254 ms. Draw took 695 ms, after paint took **954 ms**, two more fresh contexts took 411 and 429 ms and warm reloads took 222, 231 and 219 ms. All three pan trials logged 144 animation callbacks/s with p95 intervals of 7.1–7.2 ms. A 420,530-byte snapshot covered sequence 1,920 with 80 additional updates. Each server's JavaScript heap grew from about 12 MiB to 21–22 MiB. These are point samples. They do not establish long-run leak freedom.

These tests used the Windows and WSL environment described in [the benchmark](benchmark.md). Before the cold measurement the lab restarted PostgreSQL and both realtime processes, then checked general service health without touching the board. It did not flush the OS cache. Host load, API latency and even local file access varied considerably during the audit. No single change accounts for all measured differences.

The independent repeat at 14:18 UTC used a newly populated board and new stores. The cold draw took 843 ms and after paint took **873 ms**. Other fresh contexts took 418 and 407 ms after paint. Warm reloads took 274, 261 and 262 ms. The revised build met the two-second target on all 12 observations across these two runs. Only two observations had cold replica caches.

## Verification boundaries

The public hooks are `POST /api/eval/session`, `GET` and `POST /api/boards/{board_id}/objects`, and `PATCH /api/boards/{board_id}/objects/{id}`. The tests validate role tokens, response fields and browser visibility. The gates test restarts the real API entry point with ENABLE_EVAL absent. All four routes returned 404 while an owner's normal board and state requests returned 200.

Compose and Caddy validated locally. Synthetic configuration markers confirmed that only web publishes ports, only the worker receives the text key and only FastAPI receives the transcription key. The static bundle check searched for provider and internal credential markers. The Python image now uses pinned runtime packages and omits test modules. The Compose health probe reads the real static shell over container loopback. Local tests used PostgreSQL 14 and Redis 6 in WSL. Compose targets PostgreSQL 16 and Redis 7.

Docker Engine was unavailable. Image builds, Linux package resolution, Compose networking, named volume recreation, container shutdown and GitHub Actions execution are unverified. Public HTTPS, WSS, physical microphone access and real deployment performance remain unverified. Earlier [provider results](providers.md) are historical. Use the [release guide](release.md) to reproduce the local checks and complete the container and live checks after authorization. No public repository or deployment was created.
