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
| GET /ai | Shared operations with operation_id and undone |
| POST /ai/undo | Reverse an operation by operation_id |

WebSocket /ws/{id} takes token and generation in its query. Close code 4403 signals a permission issue. Code 4409 requires reopening the active generation. Disable cross-tab broadcast in the client to keep board generations and user identities isolated.

See [HTTP contracts](api/CONTRACT.md) and [realtime notes](realtime/README.md).
