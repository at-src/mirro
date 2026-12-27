# Earlier local coverage, 26 December

These checks used local services and synthetic data. See [the current test guide](TESTING.md) for release results and commands.

| Area | Evidence | Local result |
|---|---|---|
| Authentication, workspaces and permissions | api/test_api.py and web/tests/product.mjs | Registration, board sharing, roles, threads and notifications passed |
| Object API | web/tests/live.mjs | Authenticated GET, POST and PATCH, including denied writes |
| Canvas | web/src/canvas/tests/run.mjs | Six types, movement, resizing, frame children, connectors, undo and downloads passed in an isolated document |
| Realtime | web/tests/live.mjs | Six distinct users in six independent Chrome processes through Caddy. Each write reached the API and all contexts received the new object |
| Concurrency | web/tests/blackbox.mjs | Ten authenticated editors through Caddy, 150 concurrent-client creates, five disjoint patches and five offline branches. All client documents matched the viewer API |
| Offline | Both browser suites | Offline edit absent on server until reconnect, online and offline edits merged, cached template reopened without network |
| Persistence | Realtime store tests and blackbox.mjs | Twelve offline document branches, repeated compaction, concurrent restores, stale generations and first-write rollback. Verified acknowledged edits across Redis loss, replica kills and PostgreSQL restart |
| Performance | web/tests/benchmark.mjs | See the cold and warm results and contention caveat in the benchmark report |
| AI and voice | api/test_pipeline.py and web/tests/providers.mjs | Synthetic provider run through Caddy including a dropped response, one job after retry and shared undo. Earlier [paid browser checks](providers.md) cover all four text features and voice transcription |
| Recovery | api/test_worker.py, api/test_recovery.py, api/test_spend.py | Real worker process kill, aged pending delivery, lost dispatch, timeout, simultaneous replay, duplicate charge protection, quota and stale job tests passed. See [recovery assumptions](worker.md) |
| Engineering | Clean installs, TypeScript builds, API and realtime suites | 41 Python tests and 20 realtime tests passed. One upstream Starlette TestClient deprecation warning. Compose configuration and Caddy validated with their own CLIs |
