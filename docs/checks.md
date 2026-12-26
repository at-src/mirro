# Verification record

The [pre-release audit](audit.md) contains the updated regression coverage and release status. Earlier benchmark and provider measurements below retain their original test conditions.

Local checks performed on 26 December 2026. See [the benchmark](benchmark.md) for hardware and measurement boundaries and [the release guide](release.md) for reproduction. The web tests used headless Chrome, the actual FastAPI and Node processes on Windows, and dedicated PostgreSQL 14 and Redis 6 instances in WSL. Test accounts contained synthetic data.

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

Local browser polling delivers threads and inbox entries within seconds. Alert counts are independent of the ephemeral cursor channel. The previous generation download exports local JSON for inspection. It is not an automatic import or merge.

## Remaining before submission

- Run the container checks in [the release guide](release.md). Docker Engine was unavailable on the development machine. Native Caddy ran the same gateway config with loopback upstream overrides. GitHub Actions has not run remotely.
- Configure the approved deployment environment separately and repeat live checks on the public HTTPS origin. Keep local credentials private. The browser test used a synthetic microphone input. Test physical microphone permissions on the judging browser.
- Confirm the host and public HTTPS address before provisioning or deployment. Test WSS, role revocation, reconnect and redirects through the real gateway.
- Back up the host before changes. A logical PostgreSQL backup can be captured with `docker compose exec -T db pg_dump -U mirro -Fc mirro > mirro.dump` from a Linux shell outside the repository. Test restoration into a separate empty database before relying on it. Preserve Redis data for pending work.
- With approval, create the public repository after the brief unlock time, push the reviewed commit, and check repository visibility when signed out. Do not include environment files.
- Re-run the public evaluation session and object tests. Run the benchmark with BASE_URL set to the approved live origin. Check results before reporting a pass.
- Check the application and repository links in an incognito window. Keep evaluation enabled and the host running throughout judging.
