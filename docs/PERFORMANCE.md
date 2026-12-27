# Mirro performance

[Live application](https://mirro-accio.vercel.app) · [Benchmark source](../web/tests/benchmark.mjs) · [Collaboration tests](../web/tests/blackbox.mjs)

## Opening a 2,000-object board

The completed production benchmark on 27 December 2026 recorded a **959 ms median** for a fresh browser and **506 ms** for a reload. The table shows all three pairs from the run that started at 10:34:45 UTC on application revision [470efef](https://github.com/at-src/mirro/commit/470efef).

| Trial | Fresh browser | Reload | Pan callbacks per second | P95 frame interval |
| --- | ---: | ---: | ---: | ---: |
| 1 | 1,598 ms | 525 ms | 114.1 | 14.1 ms |
| 2 | 959 ms | 376 ms | 126.0 | 14.0 ms |
| 3 | 837 ms | 506 ms | 120.3 | 14.1 ms |

Six concurrent writers populated a 50 by 40 grid with sticky notes, rectangles, ellipses, text, connectors and frames. The benchmark verified the IDs and submitted fields of all 2,000 objects before opening the board.

The timer starts at navigation. Once the full model is present and Konva draws the visible scene, the browser records two animation callbacks to estimate when the board appears. Each fresh trial starts with empty browser storage. The reload uses the same context after the service worker becomes ready. Import time and WebSocket readiness are measured separately from painting.

The pan test holds the mouse down and sends pointer movements on each animation frame for three seconds. It checks that the camera actually moved, then reports the callback rate and the 95th percentile interval. The [renderer](../web/src/canvas/render.ts) skips drawing objects outside the padded viewport.

## Collaboration

Ten independent editors created 150 objects on the hosted board at **80 acknowledged creates per second**. The [public API test](../web/tests/blackbox.mjs) checked the saved objects by ID, combined simultaneous field edits and merged five offline branches.

For 50 edits, the harness timed the interval from a local Yjs mutation to the next connected peer observing that change.

| Median | P95 | P99 |
| ---: | ---: | ---: |
| 67.99 ms | 80.83 ms | 91.20 ms |

The [six-browser test](../web/tests/live.mjs) also compared SVG labels from all six clients. This checks the scene a user can export after synchronization.

## Snapshot recovery

In the [isolated release lab](TESTING.md#disposable-native-stack), PostgreSQL and both realtime replicas restarted after 2,000 writes. The latest checkpoint covered sequence 1,920. Node loaded the 420,526-byte snapshot and replayed the remaining 80 updates. The three fresh contexts recorded 2,143, 946 and 1,386 ms. Reloads took 609, 639 and 672 ms. This run exercised a cold server cache separately from the hosted browser test.

## Environment and reproduction

The production client ran headless Chrome 159.0.8154.113 at 1440 by 900 on Windows with an Intel Core i5-10300H and 8 GiB RAM. The Vercel frontend forwarded API traffic to a t3.medium in Mumbai. Both realtime replicas, Caddy, FastAPI, the Python worker, PostgreSQL and Redis ran on that host. Browsers connected directly to the gateway over WSS.

To repeat the tests, start a [disposable Compose deployment](DEPLOYMENT.md) with `ENABLE_EVAL=true`. Install Chrome and set `CHROME_PATH` to the browser executable, or install Playwright Chromium for the benchmark. Run these commands from the repository root.

```sh
npm --prefix web ci
export BASE_URL=http://localhost
WARM=1 node web/tests/benchmark.mjs
node web/tests/blackbox.mjs
SIX_BROWSERS=1 node web/tests/live.mjs
```

The benchmark defaults to three fresh contexts. `WARM=1` adds a reload for each. Set `STRICT_LOAD=1` to enforce the two-second threshold in a script. For split hosting, set `WS_ORIGIN` to the secure WebSocket gateway origin when running the public API test.
