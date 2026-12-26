# Verification record

Local checks performed on 26 December 2026. See [the benchmark](benchmark.md) for hardware and measurement boundaries. The web tests used headless Chrome, the actual FastAPI and Node processes on Windows, and dedicated PostgreSQL 14 and Redis 6 instances in WSL. Test accounts contained synthetic data.

| Area | Evidence | Local result |
|---|---|---|
| Authentication, workspaces and permissions | api/test_api.py and web/tests/product.mjs | Registration, board sharing, roles, threads and notifications passed |
| Object API | web/tests/live.mjs | Authenticated GET, POST and PATCH, including denied writes |
| Canvas | web/src/canvas/tests/run.mjs | Six types, movement, resizing, frame children, connectors, undo and downloads passed in an isolated document |
| Realtime | web/tests/live.mjs | Six distinct users in independent contexts. Development run alternated between two processes. Each write reached the API and all contexts received the new object |
| Concurrency | realtime/tests/integration.test.ts | Ten simultaneous editing sockets across replicas, plus concurrent API writes. Authorization was stubbed in this test |
| Offline | Both browser suites | Offline edit absent on server until reconnect, online and offline edits merged, cached template reopened without network |
| Persistence | Realtime integration and live.mjs | Reconstruction, compaction, saved version restore and generation switch passed |
| Performance | web/tests/benchmark.mjs | Five fresh contexts with warm local services under two seconds |
| AI and voice | api/test_pipeline.py | The four text operations, shared reversal for the three canvas actions and transcription request contract passed using loopback provider responses |
| Recovery | api/test_worker.py | Reclaimed an artificially aged pending job and checked replay behavior |
| Engineering | TypeScript builds, API and realtime suites | Seven Python tests and four realtime tests passed. The Compose file parsed as YAML |

Local browser polling delivers threads and inbox entries within seconds. Alert counts are independent of the ephemeral cursor channel. The previous generation download exports local JSON for inspection. It is not an automatic import or merge.

## Remaining before submission

- Run Docker Compose with the actual container engine and validate Caddy. Docker was unavailable on the development machine. GitHub Actions has not run remotely.
- Supply text model and Pascal credentials in the host environment. Run actual clustering, diagram generation, summary, critique and microphone tests. Check permission denial, job progress and cross-user reversal with the live model. No provider quality claims are based on fixtures.
- Confirm the host and public HTTPS address before provisioning or deployment. Test WSS, role revocation, reconnect and redirects through the real gateway.
- Back up the host before changes. A logical PostgreSQL backup can be captured with `docker compose exec -T db pg_dump -U mirro -Fc mirro > mirro.dump` from a Linux shell outside the repository. Test restoration into a separate empty database before relying on it. Preserve Redis data for pending work.
- With approval, create the public repository after the brief unlock time, push the reviewed commit, and check repository visibility when signed out. Do not include environment files.
- Re-run the public evaluation session and object tests. Run the benchmark with BASE_URL set to the approved live origin. Check results before reporting a pass.
- Check the application and repository links in an incognito window. Keep evaluation enabled and the host running throughout judging.
