# Access checks and realtime failover

## Access lifetime

A bearer token identifies the account for seven days. It carries no authorization decisions. The API resolves current membership for each board request. The private socket-access route checks the internal service secret and bearer token, then returns the user's display name and current role in one query. Removing or downgrading a member therefore affects new authorization checks immediately, including checks from an already connected browser. In-flight requests that already passed authorization may finish. The realtime server manages disconnects separately.

With Redis configured, login and registration share a fixed minute window of 12 attempts per normalized email. The counter key includes a digest of the email. A response of 429 includes a Retry-After value in seconds. If Redis is unavailable, existing Postgres accounts can still authenticate. A semaphore limits concurrent Argon2 operations in each API process. This rate limit is per email, so a public deployment should also apply resource limits at its edge.

## Workspace inheritance

- Only owners administer a workspace. An editor can create a board there. The workspace owner retains ownership of that board.
- Owners can rename or delete a workspace from its sidebar menu. Both `PATCH` and `DELETE` on `/api/workspaces/{workspace_id}` check the owner ID in the SQL mutation. After confirmation, deletion permanently removes the workspace and all its boards, version history, comments, memberships and share links in one transaction. Provider spending records are retained.
- New workspace invitations grant inherited roles on present and future boards. Creating a board and changing a workspace role acquire the same workspace row lock. Each mutation checks current access after taking the lock.
- Changing an existing workspace member's role updates only existing inherited grants. It preserves explicit board overrides and does not restore a board membership removed by an owner.
- Removing a workspace member removes inherited grants. A separate board grant is independent. Reinviting the removed user is a new grant to current boards.
- A share link can grant or increase access. It never demotes an owner or editor. Revoking a link stops future redemptions. To remove an existing member, remove their board membership and revoke applicable links.
- Owners can copy the same active invitation for each role. Creation and revocation take a PostgreSQL board lock so concurrent requests reuse a single link. The API derives the invitation with HMAC over a dedicated context, board ID, role and random share ID. PostgreSQL stores only the token hash. Revoking and recreating generates a new ID. Older random links and links issued before a signing key change remain valid by hash until revoked. Their original URLs cannot be copied again from the dialog.

SQL mutations such as posting a comment check the current role inside the transaction. A key-share lock on the board and shared lock on membership keep the grant stable until commit, while allowing concurrent comments. The object anchor is checked through a single-object lookup before the transaction opens. The API does not keep a Postgres transaction open while waiting for a remote HTTP response.

## Realtime availability

Set REALTIME_URL to the first internal Node origin and optionally set REALTIME_FALLBACK_URL to a second origin. Both instances must use the same Postgres datastore, Redis service and internal secret. This affects API and worker HTTP traffic. The gateway handles browser socket routing.

| Failure | Secondary retry |
|---|---|
| Connection refused or connection timed out before delivery | All operations |
| Response lost, read/write timeout, HTTP 502/503/504 | Reads and deduplicated AI apply/undo only |
| Authorization failure, validation failure or revision conflict | Never |

The client makes one fallback attempt. Replaying an ordinary object create after a lost response could duplicate a sticky. Replaying a PATCH could overwrite a newer field value. For those cases clients should refetch the current document before deciding whether to resubmit. The evaluator's object list exposes only the objects array. Private generation and revision metadata remain available to the AI worker.

## Focused checks

From the api directory, point DATABASE_URL at an isolated PostgreSQL database ending in _test and REDIS_URL at a test Redis database. Run `python -m pytest -q test_api.py test_bridge.py`. These tests use real SQL transactions and Redis counters, with a simulated service transport for network failures. They exercise concurrent board creation and grants, revocation while a comment is awaiting its object lookup, session expiry, malformed payloads, mention notifications, exact evaluation shapes and safe retry decisions.
