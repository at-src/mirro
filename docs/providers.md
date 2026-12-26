# Provider verification · 26 December 2026

These checks used the real provider endpoints from a local application. The two browser contexts used different accounts and realtime processes. Synthetic evaluation boards contained only test material. No public deployment was involved.

| Browser action | Observed result |
|---|---|
| Select four sticky notes and cluster | Two named frames, Database performance and Signup UX. The original four notes moved. Undo restored their positions and preserved a later text edit. |
| Request a URL shortener diagram | Four native nodes and three connectors with valid endpoint IDs. Undo preserved a subsequently edited node. |
| Summarize the board | A native frame and editable summary containing action items. A repeat check used the second browser's canvas text editor to change the summary before shared undo. Its text survived and its removed frame reference was cleared. |
| Critique an API server and single database | Six comments referencing real objects. The other browser displayed a comment pin and the initiating browser opened the thread. |
| Record a sticky | One 3.4-second recording through Chrome's fake microphone, MediaRecorder, FastAPI and real Pascal transcription. The result read “Review the database backup plan”. Both contexts saw the sticky and its undo. A physical microphone and public HTTPS remain untested. |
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
$env:SAMPLE_WAV = "C:\path\to\sample.wav"
node tests/providers.mjs voice
```

Run `python api/deepseek.py` from the repository root with DATABASE_URL set for an aggregate local ledger report. Keep the environment and logs outside Git.
