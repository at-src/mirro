# Provider verification

## Hosted application, 27 December 2026

Two Chrome sessions on the same disposable board exercised each operation. The production worker recorded four successful DeepSeek responses with the following provider token counts. The estimates use the worker ledger at the time of the requests.

| Job | Input | Output | Estimated USD | Observed result |
| --- | ---: | ---: | ---: | --- |
| Cluster | 295 | 34 | 0.000064650 | Two themes for four notes |
| Diagram | 327 | 72 | 0.000073434 | Four editable nodes and three attached connectors |
| Summary | 265 | 63 | 0.000058734 | Summary text with action items |
| Critique | 282 | 214 | 0.000170700 | Three comments on existing objects |
| Total | 1,169 | 383 | 0.000367518 | All four HTTP 200 |

The second session reversed each of the first three jobs after a manual change. Both browsers showed the preserved object. Two undo and redo cycles retained the object IDs and sidebar state across reloads. Each job reached 100 percent. No extra generation request was required for redo.

A short WAV played through Chrome's simulated microphone reached PascalAI through the production HTTPS API. The transcript was ?Review the database backup plan?. Both browsers saw the sticky and its removal on undo. PascalAI did not report a price. This test does not cover physical microphone hardware.

## Earlier local run, 26 December 2026

These checks used the real provider endpoints from a local application. The two browser contexts used different accounts and realtime processes. Synthetic evaluation boards contained only test material. No public deployment was involved.

| Browser action | Observed result |
|---|---|
| Select four sticky notes and cluster | Two named frames, Database performance and Signup UX. The original four notes moved. Undo restored their positions and preserved a later text edit. |
| Request a URL shortener diagram | Four native nodes and three connectors with valid endpoint IDs. Undo preserved a subsequently edited node. |
| Summarize the board | A native frame and editable summary containing action items. A repeat check used the second browser's canvas text editor to change the summary before shared undo. Its text survived and its removed frame reference was cleared. |
| Critique an API server and single database | Six comments referencing real objects. The other browser displayed a comment pin and the initiating browser opened the thread. |
| Record a sticky | One 3.4-second recording through Chrome's fake microphone, MediaRecorder, FastAPI and real Pascal transcription. The result read “Review the database backup plan”. Both contexts saw the sticky and its undo. This run used a simulated microphone on localhost. |
| Track jobs | Polling observed queued 0%, processing 15%, generating 40%, applying 85% and completed 100% across the runs. Fast transitions can occur between polls. |
| Cross-replica behavior | Both contexts reached matching counts. The editor reversed owner-initiated operations using the shared Facilitator controls. The first three follow-up text edits used authorized PATCH requests. The repeated summary used the actual canvas editor. |

## DeepSeek usage

The worker requested deepseek-flash with thinking disabled, JSON mode and a Pydantic schema embedded in each prompt. All five completions returned HTTP 200. Provider-reported cache hits were zero. Costs below are estimates from reported token counts and [published pricing](https://api-docs.deepseek.com/quick_start/pricing). The Saturday off-peak rates used here are $0.15 per million uncached input tokens and $0.60 per million output tokens.

| Job | Input | Output | Estimated USD |
|---|---:|---:|---:|
| Clustering | 279 | 31 | 0.00006045 |
| Diagram | 311 | 71 | 0.00008925 |
| Summary | 233 | 79 | 0.00008235 |
| Critique | 266 | 342 | 0.00024510 |
| Summary undo regression | 233 | 81 | 0.00008355 |
| **Total** | **1,322** | **604** | **0.00056070** |

The spending guard allocated $0.00112140 at peak rates against the $0.30 cap. There were no unsettled reservations. The provider's balance endpoint returned the same two-decimal value before and after, so the exact invoice debit cannot be distinguished. Account balances and credentials are intentionally absent from this public-facing report. Pascal billing is separate. The transcript response did not include a monetary charge.

## Repeat deliberately

Running these checks consumes provider credits. They are excluded from CI. Start the local development setup with both replicas, credentials, a dedicated test database and ENABLE_EVAL=true. Use synthetic content only. The test creates new temporary-use boards and leaves them available for inspection. From web/ on PowerShell, opt in explicitly.

```powershell
$env:MIRRO_PROVIDER_CHECK = "yes"
node tests/providers.mjs cluster diagram summary critique
# Optional. Supply a short non-personal WAV saying “Review the database backup plan”.
$env:SAMPLE_WAV = "./sample.wav"
node tests/providers.mjs voice
```

Run `python api/deepseek.py` from the repository root with DATABASE_URL set for an aggregate local ledger report. Keep the environment and logs outside Git.
