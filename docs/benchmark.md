# Canvas load and navigation

The benchmark opens a real board through the application, using a fresh browser context per trial. These local measurements cover a cold browser context with a **warm server** and loopback networking. They do not establish latency for remote clients or cold service starts.

## Reproduce

1. Start the API, realtime server, Redis and PostgreSQL. Enable the evaluation routes with `ENABLE_EVAL=true` in the API environment.
2. In `web/`, install dependencies with `npm ci`, then build and serve with `npm run build` and `npm run preview -- --host 127.0.0.1`. The preview proxies API and WebSocket traffic to the local services.
3. Install a Playwright browser with `npx playwright install chromium` or set `CHROME_PATH` to an existing Chrome binary.
4. In another shell in `web/`, run `node tests/benchmark.mjs`. The default is three trials. Set `TRIALS=5` to repeat the five-trial run below. To test an authorized deployment, set `BASE_URL` to its origin.

The default run creates an evaluation board, four users and 2,000 objects via the actual API. It leaves the board available for inspection. To reuse an equivalent board, provide `BOARD_ID` and `OWNER_TOKEN` in the environment. Use disposable test data and keep tokens out of source control.

## Method

Six concurrent writers post a repeating mix of stickies, rectangles, text, ellipses, connectors and frames on a 50 × 40 grid. Each object has a short label. The script verifies 2,000 unique IDs via GET before opening the board. Population time is reported separately from navigation.

- **Draw** measures navigation start through authentication, application loading, WebSocket sync and the first completed Konva draw with all 2,000 objects in the client model. Viewport culling draws only visible objects at 100% zoom.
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
