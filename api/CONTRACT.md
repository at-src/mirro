All URLs below use /api prefix. JSON incl errors {detail:string}. Bearer token for all except /auth, /eval/session, /health. All dates ISO. Brackets below denote arrays. Omit optional fields. List responses wrapped. JSON always including deletes.
- GET /health -> {ok:true}
- POST /auth/register {name,email,password(min8)} or /auth/login {email,password} -> {token,user:{id,name,email}}
- GET /me -> {id,name,email}
- GET /workspaces -> {workspaces:[{id,name,owner_id,role}]}
- POST /workspaces {name} -> {id,name,owner_id}
- GET /workspaces/{id}/members -> {members:[{id,name,role}]} (owner only)
- POST /workspaces/{id}/members {email,role:editor/commenter/viewer} -> {ok:true} (owner adds or updates an existing user)
- DELETE /workspaces/{id}/members/{user_id} -> {ok:true} (owner removes workspace and inherited board access)
- GET /boards -> {boards:[Board]}; Board = {id,name,role,workspace_id,created_at,updated_at}
- GET /boards/{id} -> Board
- POST /boards {name,workspace_id?} -> Board (defaults to own first workspace)
- PATCH /boards/{id} {name} -> Board (editor or owner); DELETE /boards/{id} owner -> {ok:true}
- POST /join {token} -> Board. Token = share link token. Sign in/register first.
- GET /notifications -> {unread_count,notifications:[{id,board_id,board_name,object_id,comment_id,kind:'reply'|'mention',text,name,read,created_at}]}. Counts all accessible unread messages. Returns up to 100 items, unread first, newest first within each group.
- POST /notifications/{id}/read -> {ok:true}
- POST /notifications/read-all -> {updated:number}. Marks all accessible unread notifications for the signed-in user, including those beyond the first 100.

Remaining paths relative to /api/boards/{id}. Also see ../CONTRACT.md
- GET /members -> {members:[{id,name,role}]} (id=user ID)
- PATCH /members/{user_id} {role:editor/commenter/viewer} or DELETE /members/{user_id} owner -> {ok:true}
- POST /shares {role:editor/commenter/viewer,existing_id?:string} owner -> {token,id,created_at}. Returns the same active reusable link for the board and role. Supplying existing_id copies only that link and returns 409 if unavailable.
- GET /shares -> {shares:[{id,role,created_at,reusable}]} or DELETE /shares/{id} owner -> {ok:true}. Earlier links with reusable=false can still be redeemed or revoked.
- GET /comments -> {comments:[Comment]}. Comment={id,user_id,name,text,object_id,parent_id|null,created_at,ai:boolean}. WebSocket message type 5 signals changes. Polling covers missed hints.
- POST /comments {object_id,text,parent_id?:string,mentions?:string[] user ids} -> Comment. Send the selected member IDs to disambiguate identical names. Unique typed @Display Name mentions also work. The optional Idempotency-Key header deduplicates retries per author and board. A reply mentioning its recipient produces one notification. Self-mentions produce none.
- POST /jobs {kind:'diagram'|'cluster'|'summary'|'critique',prompt?:string,object_ids?:string[],x?:number,y?:number} -> Job. x,y top-left of generated content world coords. object_ids selected IDs required for cluster. GET /jobs/{job_id} -> Job={id,kind,status:'queued'|'processing'|'generating'|'applying'|'completed'|'failed',progress:0..100,error:string|null,result:null|{operation_id?:string,summary?:string,comment_ids?:string[]}}. Poll every ~1s.
- Optional `Idempotency-Key` on POST /jobs scopes retries to a board and user. An identical request returns the original job. Changing the payload for the same key returns 409. The web client retries once on a network failure or gateway 502, 503 or 504. See [worker delivery](../docs/worker.md).
- POST /transcribe multipart file field 'file' -> {text} (web to add sticky)
