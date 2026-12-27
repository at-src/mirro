# Performance measurements

## Submission URL, 27 December 2026

These are browser observations for [Mirro](https://mirro-accio.vercel.app) at application revision `470efef`. The Vercel frontend forwards API requests to one EC2 t3.medium in Mumbai. Both realtime containers, Caddy, the Python services, PostgreSQL and Redis share the host. The client ran headless Chrome 159.0.8154.113 at 1440 by 900 on Windows, an i5-10300H with eight logical processors and 8 GiB RAM. Traffic crossed the public internet.

The [benchmark](../web/tests/benchmark.mjs) creates 2,000 objects on a 50 by 40 grid, cycling through all six types. Six concurrent writers submit individual requests. It verifies every field before timing navigation. A fresh trial uses a new browser context with no local copy. A warm trial reloads that same page after the service worker is ready. The production server was left running.

| Attempt | Fresh after paint (ms) | Warm after paint (ms) | Pan callbacks/s | P95 interval (ms) |
| --- | ---: | ---: | ---: | ---: |
| First import, trial 1 | 1,640 | 484 | 108.2 | 14.1 |
| First import, trial 2 | Timed out at 20 s | No sample | No sample | No sample |
| Second import, trial 1 | 1,598 | 525 | 114.1 | 14.1 |
| Second import, trial 2 | 959 | 376 | 126.0 | 14.0 |
| Second import, trial 3 | 837 | 506 | 120.3 | 14.1 |

The first import took 28.329 seconds without a reset. The benchmark stopped on its second fresh navigation while waiting for the 2,000-object marker. A new import took 50.551 seconds with six connection resets, all recovered by the existing retry using the same object ID. No retry conflicted. All six loads in that repeat met the two-second target. Across both attempts **four of five fresh navigations** met it. The timeout remains unexplained. Import time is separate from opening an existing board.

The after-paint estimate starts at navigation and ends two animation callbacks after the first draw with the full model. Culling skips offscreen drawing. This marker can precede WebSocket readiness. Panning uses a mouse press and synthetic pointer movement for three seconds. The rate measures animation callbacks, not frames presented by the display.

## Production collaboration

The [black-box harness](../web/tests/blackbox.mjs) verified 150 concurrent REST creates at 80 acknowledged creates per second in this run. Ten distinct writers converged. Five offline branches merged. For 50 socket edits observed by the next peer, p50, p95 and p99 were 67.99, 80.83 and 91.20 ms. A separate six-process Chrome run compared the exported scene from each browser. These workloads do not measure maximum capacity.

## Isolated restart, 27 December

The local release lab on the same Windows client ran PostgreSQL and Redis inside WSL. The first lab attempt could not reach PostgreSQL from Windows immediately after the Linux restart. The supervisor now checks readiness with a database query before starting the Node processes. It does not query the test board. Timings still begin at browser navigation.

The repeat restarted PostgreSQL and both replicas after 2,000 writes. The first draw took 1,557 ms and the two-frame estimate reached **2,143 ms**, above target. The next fresh estimates were 946 and 1,386 ms. Reloads took 609, 639 and 672 ms. Five of six passed. The lab reported 102.8, 99.3 and 96.1 pan callbacks/s. This measurement included a cold board cache. The public deployment stayed online throughout.

At sequence 2,000 the checkpoint was 1,920 with a 420,526-byte snapshot and 80 later updates. The two Node processes reported about 62 and 60 MiB resident after loading. Process memory includes the runtime and shared pages. This sample cannot establish memory per board.

## Repeat the measurement

Use a disposable instance with the evaluation flag enabled. Run from the repository root after installing web dependencies. Set `CHROME_PATH` to a Chrome executable or install Playwright Chromium. The default is three fresh trials. `STRICT_LOAD=1` turns a missed target into a failing exit code.

```sh
BASE_URL=http://localhost WARM=1 node web/tests/benchmark.mjs
```

[Testing](TESTING.md) describes the separate local cold-server measurement. The results below predate the submission run. Different revisions, connection paths and hardware load make them unsuitable for a combined average.

## Earlier measurements

## Vercel frontend and Mumbai backend, 27 December 2026 IST

The deployed app was revision `1bc4118`. The Vercel frontend forwarded HTTP to the same EC2 backend described below. Chrome connected directly to the secure WebSocket gateway. Hardware, browser version and viewport matched the 26 December measurements. A fresh browser context starts with empty browser storage. Neither the server nor its caches were reset between trials.

From the repository root, set `BASE_URL` to the HTTPS frontend, `CHROME_PATH` to Chrome and `WARM=1`, then run `node web/tests/benchmark.mjs`. This creates a new board and submits 2,000 individual POST requests through six concurrent writers. Import time is separate from navigation time. The fresh measurement ends after painting all 2,000 objects and can precede the first WebSocket message.

| Import client | Import seconds | Fresh after paint (ms) | Warm after paint (ms) | Pan callbacks/s |
|---|---:|---|---|---|
| Node, explicit object IDs | 59.08 | 1,969 / 1,779 / 1,020 | 472 / 456 / 380 | 126.7 / 104.1 / 129.0 |
| Chrome HTTP/2, separate diagnostic run | 35.49 | 1,770 / 1,023 / 1,067 | 390 / 382 / 383 | 133.0 / 138.3 / 134.4 |

Three earlier Node imports stopped on connection resets before reaching 2,000 writes. A separate diagnostic used Chrome page fetches for the import, closed that browser, and ran the same navigation measurements. That comparison does not establish the cause of the resets.

The updated Node importer retries a reset once with an identical object ID, reports resets and retry conflicts, and checks all submitted fields by ID. Set `STRICT_TRANSPORT=1` to fail on the first reset. The completed Node run verified every field and recorded zero resets and zero retry conflicts. The slowest fresh result left only 31 ms of headroom, so these observations do not guarantee sub-two-second loads.

## Public HTTPS deployment, 26 December 2026

Revision `2c27b33` ran on a single Mumbai EC2 t3.medium with standard CPU credits, 4 GiB RAM and a 30 GiB gp3 volume. The two realtime containers shared this host with Caddy, the API, the worker, PostgreSQL and Redis. The client was Chrome 159.0.8154.113 on Windows 11, an i5-10300H with 8 GB RAM and a 1440 × 900 viewport. Traffic crossed the public internet.

With `BASE_URL` set to the HTTPS origin, `CHROME_PATH` set to Chrome and `WARM=1`, run `node web/tests/benchmark.mjs`. It creates a disposable board. Six concurrent writers submitted 2,000 individual POSTs in 101.28 seconds before timing navigation. The board had a checkpoint at revision 1,920. Each fresh context started without IndexedDB or browser cache. Services stayed running throughout. Server caches were not explicitly flushed.

| Trial | Fresh after paint (ms) | Warm after paint (ms) | Pan callbacks/s | P95 interval (ms) |
|---|---:|---:|---:|---:|
| 1 | 1,616 | 774 | 130.7 | 13.9 |
| 2 | 2,813 | 575 | 136.0 | 13.7 |
| 3 | 1,170 | 510 | 135.4 | 13.8 |

Five of six samples met the two-second target. Trial 2 received the initial board state at 2,423 ms. The fresh metric measures rendering all objects and can precede socket readiness. In the second trial the socket opened at 2,822 ms. No latency guarantee follows from three trials.

The prior deployment had one HTTP 503 during an overlapping bulk import, concurrency test and AI run. A separate import completed, but the first paint took 9,463 ms. After adding cold socket replay, fresh trials measured 2,812, 1,889 and 2,180 ms. The final version also requests a size-limited snapshot and contiguous updates alongside the editor on first visit. The socket reconciles subsequent edits. CPU credits, browser load and network conditions varied between runs. The final benchmark did not repeat the original simultaneous load mix.

## Earlier local benchmarks

See the [earlier regression record](audit.md) for the subsequent cold-load misses, startup changes and measurements on the revised bundle. The results below document earlier revisions.

The benchmark opens a real board using a fresh browser context per trial. The [release lab](TESTING.md) also measures the first board access after restarting the store and replicas. All results use local loopback networking.

## Release stack measurements

On 26 December 2026 at 09:10:34 UTC, `python tests/run_release.py load` used the production bundle through native Caddy, two realtime replicas, FastAPI, a local worker and dedicated PostgreSQL and Redis processes. Hardware and Chrome matched the environment below. The API accepted 2,000 individual objects in 28.31 seconds with six writers, roughly 71 objects/s. This preparation happened before the timed board open.

The lab stopped both realtime processes, restarted PostgreSQL and started two new replicas. A generic health request through Caddy took 63 ms before Chrome launched. This verifies database readiness without reading the board. The first trial uses empty server document caches and a fresh browser context. The OS file cache, FastAPI and Caddy remain running. Each warm trial reloads in the same context with IndexedDB and the offline shell available and checks for a live connection as well.

| Trial | Draw (ms) | After paint (ms) | Warm after paint (ms) | Pan callbacks/s | P95 interval (ms) |
|---|---:|---:|---:|---:|---:|
| Cold board | 1,379 | 1,782 | 590 | 140.7 | 7.1 |
| New browser context | 690 | 723 | 603 | 139.0 | 7.2 |
| New browser context | 775 | 809 | 560 | 144.0 | 7.1 |

The first cold trial finished loading editor code at 200 ms, received account and board state by 479 ms, began connecting the WebSocket at 807 ms and received its first message at 1,221 ms. A cold observation cannot establish a percentile or a public performance guarantee.

### Full regression run

The full lab repeated this measurement at 09:13:29 UTC after the fault and browser tests. Seeding took 16.037 seconds. Database readiness took 63 ms. The cold draw took 911 ms and the after-paint measurement was **1,142 ms**. Fresh contexts measured 685 and 660 ms after paint. Warm reloads took 519, 509 and 484 ms. Panning recorded 144 callbacks/s with a 7.2 ms p95 frame interval in all three trials. This local run met the two-second target. Verify the deployed origin separately.

### Earlier misses and interpretation

An earlier test under simultaneous installation and build load took **5,959 ms** after paint on the first cold open. After overlapping editor and metadata requests, a separate run took **3,506 ms** with account and state responses at 1,254 and 1,758 ms. Both started after a database restart without the API readiness check. The generation route used to replay the snapshot and tail even when a different replica served the WebSocket. It now reads the committed generation only. The socket checks it again under lock. The API also reuses recent pool connections first. The workload and readiness procedure changed, so these runs cannot isolate the effect of each change. Repeat on the intended host with realistic network conditions.

### Memory and query costs

The two Node processes used 65.0 and 64.9 MiB RSS before the cold open, then 85.4 and 63.3 MiB after the trials. JavaScript heaps went from 12.3 MiB each to 29.6 and 21.9 MiB. The browser reported 18.2–18.5 MiB of used JavaScript heap on warm reloads. These are point samples sensitive to garbage collection and OS paging. They exclude GPU and native browser allocations and do not measure sustained memory growth.

PostgreSQL recorded 1,985 incremental appends averaging 0.120 ms of statement execution, 15 snapshot updates averaging 8.673 ms and 16 version inserts averaging 8.637 ms. The 2,022 board head locks averaged 0.044 ms. These timings exclude HTTP, network round trips and commit overhead. The board ended with a 420,533-byte snapshot through sequence 1,920 and 80 newer updates. The lab reports aggregate statement statistics across all selected modes. Use `load` alone to isolate this workload.

### Collaboration

In a separate full run, ten authenticated writers posted 150 objects at 46 acknowledged creates/s. For 50 successive edits timed until another socket observed the new value, p50 was 24.01 ms, p95 was 39.97 ms and p99 was 94.42 ms. With 50 observations the nearest-rank p99 is the maximum. These figures describe local delivery under this script's workload.

The final regression run recorded 112 acknowledged creates/s and **11.10 / 36.79 / 51.79 ms** at p50 / p95 / p99. Different local system load can affect these small samples. Neither run measures maximum capacity.

## Reproduce

1. Start the API, realtime server, Redis and PostgreSQL. Enable the evaluation routes with `ENABLE_EVAL=true` in the API environment.
2. In `web/`, install dependencies with `npm ci`, then build and serve with `npm run build` and `npm run preview -- --host 127.0.0.1`. The preview proxies API and WebSocket traffic to the local services.
3. Install a Playwright browser with `npx playwright install chromium` or set `CHROME_PATH` to an existing Chrome binary.
4. In another shell in `web/`, run `node tests/benchmark.mjs`. The default is three trials. Set `TRIALS=5` to repeat the five-trial run below. To test an authorized deployment, set `BASE_URL` to its origin. Set `WARM=1` for reloads. The script reports PASS or MISS for the two-second after-paint target. Set `STRICT_LOAD=1` on this standalone script to return a failing exit code on a miss.

The default run creates an evaluation board, four users and 2,000 objects via the actual API. It leaves the board available for inspection. To reuse an equivalent board, provide `BOARD_ID` and `OWNER_TOKEN` in the environment. Use disposable test data and keep tokens out of source control.

## Method

Six concurrent writers post a repeating mix of stickies, rectangles, text, ellipses, connectors and frames on a 50 × 40 grid. Each object has a short label. The script verifies 2,000 unique IDs via GET before opening the board. Population time is reported separately from navigation.

- **Draw** measures navigation start through authentication, application loading and the first completed Konva draw with all 2,000 objects in the client model. Viewport culling draws only visible objects at 100% zoom.
- **After paint** measures two animation frames following that draw via an in-page observer. This approximates an opportunity to paint. It does not directly measure display hardware.
- **Pan** uses the hand tool, a real mouse press and a synthetic pointer movement on each animation frame over three seconds. The script records the average animation callback rate, the 95th percentile interval between callbacks and camera position changes. The callback rate is a responsiveness proxy, not a count of frames physically presented.

## Environment

Windows 10.0.26300, Intel Core i5-10300H (eight logical processors), 8 GiB RAM. Headless Google Chrome 159.0.8154.113 at 1440 × 900. The services and the production bundle served by Vite preview ran locally on the same development machine.

## Results

An initial three-trial run on 2026-12-26 reached the draw marker at 1,809, 799 and 705 ms. Waiting for Playwright's next visibility poll and then two frames took 2,752, 934 and 974 ms. That second measurement included external polling delay. The benchmark now starts its frame clock directly in the browser.

The following run began on 2026-12-26 at 05:38:35 UTC using the in-page observer. API population took 37.434 seconds for 2,000 individual object writes.

| Trial | Draw (ms) | After paint (ms) | Pan callbacks/s | P95 interval (ms) | Camera updates / callbacks |
|---|---:|---:|---:|---:|---:|
| 1 | 961 | 1,414 | 135.7 | 13.4 | 406 / 407 |
| 2 | 737 | 775 | 125.0 | 14.0 | 371 / 376 |
| 3 | 851 | 902 | 135.0 | 13.5 | 403 / 405 |
| 4 | 878 | 926 | 129.4 | 13.9 | 385 / 389 |
| 5 | 941 | 996 | 129.3 | 13.9 | 386 / 388 |

Median draw was **878 ms**. Median after-paint time was **926 ms**. All five in-page after-paint measurements were below two seconds locally. Re-run on the deployed origin before reporting deployment performance.

## Regression run after provider integration

On 26 December 2026 at 06:58 UTC the same local machine, Chrome and build workflow created a new 2,000-object board through six concurrent writers in 32.279 seconds. The API population time is separate from opening the board.

| Trial | Draw (ms) | Two-frame estimate (ms) | Pan callbacks/s | P95 frame interval (ms) |
|---|---:|---:|---:|---:|
| 1 | 817 | 1,712 | 134.3 | 13.8 |
| 2 | 681 | 715 | 138.7 | 7.1 |
| 3 | 716 | 745 | 144.0 | 7.1 |

Median draw was 716 ms. The two-frame estimate ranged from 715 to 1,712 ms. The first trial leaves little margin for additional network latency. These results describe a fresh browser with warm local services.
