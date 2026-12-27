# Service contracts

Object IDs and user IDs are strings. Dates are ISO timestamps. Public clients use the HTTP API and the WebSocket endpoint. Private service requests include X-Internal-Secret. Never forward arbitrary client paths or this header through the public gateway.

## Board document

Y.Doc.getMap("objects") maps IDs to nested Y.Map entries. Required keys are id, type, x, y, w, h and text. The client models text as Y.Text. Additional values include color, fontSize, frameId and the connector endpoint IDs from and to. Loose connectors run from (x,y) to (x+w,y+h). Awareness carries a user identity, color and cursor coordinates. The realtime service supplies verified names and user IDs.

## Services

FastAPI answers GET /internal/boards/{id}/access using a bearer token and the service secret. The response includes role and user identity.

Node exposes the following under /internal/boards/{id}. FastAPI forwards authorized operations from /api/boards/{id}. The worker uses the private mutation endpoint directly.

| Request | Contract |
|---|---|
| GET /objects | Current objects array under objects |
| POST /objects | Create a native object and return id |
| PATCH /objects/{id} | Apply supplied fields |
| GET /state | Current generation starting at 1 |
| GET /versions | Versions with id, name and created_at |
| POST /versions | Save a named checkpoint |
| GET /versions/{id} | Read a checkpoint for preview |
| POST /versions/{id}/restore | Restore a checkpoint as a new generation |
| POST /ai | Worker only. Supply job_id, generation, create and update. Returns operation_id |
| GET /ai | Each shared edit has operation_id, version, undone, can_redo, content_ids and object_ids. Only object_ids still present with the original identity can supply an active response. |
| POST /ai/undo | Send operation_id and version from the history entry. Reverse the AI contribution and preserve newer edits. |
| POST /ai/redo | Send operation_id and version. Replay the saved changes if can_redo is true. A conflicting board or stale transition returns 409. |

Only editors and owners can use these history routes. A successful transition returns an `undo` receipt with the new version. Redo sets `redo: true` in that receipt. Repeating an already-applied action returns success without emitting a second receipt.

WebSocket /ws/{id} takes token and generation in its query. Close code 4403 signals a permission issue. Code 4409 requires reopening the active generation. Disable cross-tab broadcast in the client to keep board generations and user identities isolated.

See [HTTP contracts](api/CONTRACT.md) and [realtime notes](realtime/README.md).
