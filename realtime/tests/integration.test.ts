import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { promisify } from "node:util"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { databaseFixture } from "./database.js"
import * as enc from "lib0/encoding"
import * as dec from "lib0/decoding"
import * as sync from "y-protocols/sync"
import * as awareness from "y-protocols/awareness"
import * as Y from "yjs"
import { WebSocket } from "ws"
import { createRealtime } from "../src/server.js"
import { load } from "../src/store.js"
import { createObject, objects, patchObject } from "../src/document.js"

async function bind(server: Server) {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port
}

function frame(write: (encoder: enc.Encoder)=>void) {
  const out = enc.createEncoder()
  enc.writeVarUint(out, 0)
  write(out)
  return enc.toUint8Array(out)
}

async function waitFor(check: () => boolean) {
  for (let i=0; i<100; i++) {
    if (check()) return
    await sleep(50)
  }
  assert.fail("Condition timed out")
}

test("durable multi-replica sync, write denial, AI retries and generation fencing", {
  skip: !process.env.TEST_DATABASE_URL, timeout: 75000
}, async t => {
  const secret = randomUUID()
  let editingAllowed = true
  const api = createServer((req,res) => {
    if (req.headers["x-internal-secret"] !== secret) return res.writeHead(403).end()
    const token = req.headers.authorization?.slice(7)
    const role = token === "slow-editor" ? "editor" :
      token === "temporary" ? editingAllowed ? "editor" : "viewer" : token
    const respond = () => res.end(JSON.stringify({role,user:{id:role,name:role}}))
    if (token === "slow-editor") setTimeout(respond,100)
    else respond()
  })
  const board = randomUUID()
  const connections: WebSocket[] = []
  const replicas: Awaited<ReturnType<typeof createRealtime>>[] = []
  t.after(async () => {
    for (const socket of connections) socket.terminate()
    for (const instance of replicas) await instance.close()
    api.close()
  })
  const { db, database } = await databaseFixture(t)
  const config = { api: await bind(api), secret, database,
    redis:process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379", compactEvery:5 }
  async function boot() {
    const replica = await createRealtime(config)
    replicas.push(replica)
    return bind(replica.server)
  }
  const [a,b] = await Promise.all([boot(),boot()])
  const request = async (url: string, path: string, body?: object, method = body ? "POST" : "GET") => {
    const res = await fetch(url + "/internal/boards/" + board + "/" + path, {
      method, headers:{"X-Internal-Secret":secret}, body: body && JSON.stringify(body)
    })
    const data = await res.json()
    assert.equal(res.status,200,JSON.stringify(data))
    return data
  }

  async function connect(url: string, token: string) {
    const ws = new WebSocket(url.replace("http://","ws://") + "/ws/" + board + "?token=" + token + "&generation=1&undoNotices=1")
    const receipts:unknown[] = []
    connections.push(ws)
    const doc = load()
    const presence = new awareness.Awareness(doc)
    t.after(() => doc.destroy())
    let synced = false
    ws.on("message", data => {
      const input = dec.createDecoder(data as Buffer)
      const type = dec.readVarUint(input)
      if (type === 4) {
        receipts.push(JSON.parse(dec.readVarString(input)))
        return
      }
      if (type === 1) {
        awareness.applyAwarenessUpdate(presence,dec.readVarUint8Array(input),"remote")
        return
      }
      const reply = frame(out => {
        const kind = sync.readSyncMessage(input,out,doc,"remote")
        if (kind === 1) synced = true
      })
      if (reply.length > 1) ws.send(reply)
    })
    await once(ws,"open")
    ws.send(frame(out => sync.writeSyncStep1(out,doc)))
    await waitFor(() => synced)
    return {doc,ws,presence,receipts}
  }

  assert.deepEqual(await request(a,"state"),{generation:1})
  assert.equal((await db.query("SELECT * FROM rt_boards")).rowCount,0)
  const sticky = {type:"sticky",x:40,y:50,w:160,h:160,text:"initial"}
  const {id} = await request(a,"objects",sticky)
  const {doc,ws,presence,receipts} = await connect(b,"editor")
  assert.equal(objects(doc).size,1)
  const badIdentity = new WebSocket(a.replace("http://","ws://")+"/ws/"+board+"?token=unknown&generation=1")
  assert.equal((await once(badIdentity,"close"))[0],4403)
  const staleEditor = new WebSocket(b.replace("http://","ws://")+"/ws/"+board+"?token=viewer&generation=1&role=editor")
  assert.equal((await once(staleEditor,"close"))[0],4403)
  const unauthenticated = await fetch(a+"/internal/boards/"+board+"/objects")
  assert.equal(unauthenticated.status,403)
  for (const role of ["viewer","commenter"]) {
    const client = await connect(a,role)
    client.doc.transact(() => patchObject(client.doc,id,{text:"forbidden"}))
    const closed = once(client.ws,"close")
    client.ws.send(frame(out => role === "viewer" ? sync.writeSyncStep2(out,client.doc) :
      sync.writeUpdate(out,Y.encodeStateAsUpdate(client.doc))))
    assert.equal((await closed)[0],4403)
  }
  assert.equal((await request(a,"objects")).objects[0].text,"initial")
  const temporary = await connect(b,"temporary")
  editingAllowed = false
  const revoked = once(temporary.ws,"close")
  temporary.doc.transact(()=>patchObject(temporary.doc,id,{text:"revoked"}))
  temporary.ws.send(frame(out=>sync.writeUpdate(out,Y.encodeStateAsUpdate(temporary.doc))))
  assert.equal((await revoked)[0],4403)
  assert.equal((await request(a,"objects/"+id)).text,"initial")

  // A reload can close the socket while a write is waiting for an access check.
  const quick = await connect(a,"slow-editor")
  for (const x of [90,91]) {
    const before = Y.encodeStateVector(quick.doc)
    quick.doc.transact(() => patchObject(quick.doc,id,{x}))
    quick.ws.send(frame(out => sync.writeUpdate(out,Y.encodeStateAsUpdate(quick.doc,before))))
  }
  quick.ws.close()
  await waitFor(() => objects(doc).get(id)?.get("x") === 91)
  await request(a,"objects/"+id,{x:sticky.x},"PATCH")

  const reader = await connect(a,"viewer")
  const preview = [{type:"ellipse",x:12,y:34,w:110,h:70}]
  presence.setLocalState({user:{name:"impersonated",color:"#0123ab"},cursor:{x:12,y:34},preview})
  const cursor = enc.createEncoder()
  enc.writeVarUint(cursor,1)
  enc.writeVarUint8Array(cursor,awareness.encodeAwarenessUpdate(presence,[doc.clientID]))
  ws.send(enc.toUint8Array(cursor))
  await waitFor(() => reader.presence.states.has(doc.clientID))
  assert.deepEqual(reader.presence.states.get(doc.clientID),{
    user:{id:"editor",name:"editor",color:"#0123ab"},cursor:{x:12,y:34},preview
  })
  assert.equal((await request(a,"objects")).objects.length,1)
  presence.setLocalStateField("preview",null)
  const clear = enc.createEncoder()
  enc.writeVarUint(clear,1)
  enc.writeVarUint8Array(clear,awareness.encodeAwarenessUpdate(presence,[doc.clientID]))
  ws.send(enc.toUint8Array(clear))
  await waitFor(() => !reader.presence.states.get(doc.clientID)?.preview)
  doc.transact(() => createObject(doc,{...sticky,id:"browser"}))
  ws.send(frame(out => sync.writeUpdate(out,Y.encodeStateAsUpdate(doc))))
  await waitFor(() => objects(reader.doc).has("browser"))
  // Simulate a reconnect that sends a live update ahead of its offline
  // predecessor. A server state-vector request recovers both changes.
  doc.transact(()=>patchObject(doc,"browser",{x:45}))
  const afterOffline = Y.encodeStateVector(doc)
  doc.transact(()=>patchObject(doc,"browser",{y:90}))
  ws.send(frame(out=>sync.writeUpdate(out,Y.encodeStateAsUpdate(doc,afterOffline))))
  await waitFor(()=>objects(reader.doc).get("browser")?.get("y")===90)
  assert.equal(objects(reader.doc).get("browser")!.get("x"),45)
  if (existsSync("../web/node_modules/y-websocket")) {
    await promisify(execFile)(process.execPath,["tests/provider.mjs",a,b,board],{timeout:55000})
    t.diagnostic("Verified additional y-websocket clients using the installed web dependencies")
  }
  const {id:version} = await request(a,"versions",{name:"Before bulk"})
  await Promise.all(Array.from({length:20},(_,i) => request(i%2?a:b,"objects",{...sticky,x:i})))
  await waitFor(() => objects(reader.doc).size === 22 && objects(doc).size === 22)
  assert.equal((await request(b,"versions/"+version)).objects.length,2)
  assert.ok((await request(a,"versions")).versions.some((v:any) => v.name==="Automatic checkpoint"))
  const rejected = await fetch(a+"/internal/boards/"+board+"/ai",{
    method:"POST", headers:{"X-Internal-Secret":secret},
    body:JSON.stringify({job_id:"conflict",generation:1,update:[{id,x:9000}],create:[{...sticky,id}]})
  })
  assert.equal(rejected.status,409)
  assert.equal((await request(a,"objects")).objects.find((o:any)=>o.id===id).x,sticky.x)
  assert.deepEqual((await request(a,"ai")).operations,[])
  const {revision} = await request(b,"objects")
  const op = {job_id:"edit",generation:1,expected_revision:revision,create:[{...sticky,id:"diagram"}],update:[{id,x:500}]}
  await Promise.all([request(a,"ai",op),request(b,"ai",op)])
  assert.equal((await request(b,"objects")).objects.length,23)
  assert.equal((await request(a,"objects/"+id)).x,500)
  const staleEdit = await fetch(b+"/internal/boards/"+board+"/ai",{
    method:"POST", headers:{"X-Internal-Secret":secret},
    body:JSON.stringify({...op,job_id:"other",create:[],update:[{id,x:5}]})
  })
  assert.equal(staleEdit.status,409)
  assert.equal((await request(b,"objects/"+id)).x,500)
  await request(a,"objects/"+id,{text:"Human"},"PATCH")
  const replies = await Promise.all([a,b].map(url=>request(url,"ai/undo",{operation_id:"edit"})))
  await waitFor(()=>receipts.length===1 && reader.receipts.length===1)
  assert.deepEqual(receipts,[{operation_id:"edit",version:1,kind:"cluster",edited:[id],linked:[]}])
  assert.deepEqual(reader.receipts,receipts)
  assert.deepEqual(replies.flatMap(reply=>reply.undo ? [reply.undo] : []),receipts)
  assert.deepEqual((await request(a,"ai")).operations,[{operation_id:"edit",undone:true,version:1,
    can_redo:true,content_ids:["diagram"],object_ids:[]}])
  const restored = (await request(a,"objects")).objects
  assert.equal(restored.length,22)
  assert.deepEqual(restored.find((obj:any) => obj.id===id),{...sticky,id,text:"Human"})
  // Two clusters can use the same positions. A reversal of the older
  // operation must leave the newer layout intact and survive compaction.
  const cluster = (job:string,x:number) => ({
    job_id:job,generation:1,create:[{...sticky,id:job,type:"frame"}],
    update:[{id,x,y:200,frameId:job}]
  })
  await request(a,"ai",cluster("first",100))
  await request(b,"objects/"+id,{x:80},"PATCH")
  await request(b,"ai",cluster("second",300))
  await request(a,"objects/"+id,{text:"Reviewed"},"PATCH")
  await Promise.all([a,b].map(url=>request(url,"ai/undo",{operation_id:"first"})))
  assert.deepEqual(await request(b,"objects/"+id),{...sticky,id,x:300,y:200,frameId:"second",text:"Reviewed"})
  await request(b,"ai/undo",{operation_id:"second"})
  assert.deepEqual(await request(a,"objects/"+id),{...sticky,id,x:80,text:"Reviewed"})
  assert.equal((await request(a,"objects")).objects.length,22)
  // A fully edited cluster leaves nothing to restore. Both replicas still
  // need a receipt, once, and the operation must not invent a Yjs delta.
  await request(a,"ai",{job_id:"no-delta",generation:1,update:[{id,x:405}]})
  await request(b,"objects/"+id,{x:80},"PATCH")
  const prior = (await request(a,"objects")).revision
  await request(a,"ai/undo",{operation_id:"no-delta"})
  await waitFor(()=>receipts.length===4 && reader.receipts.length===4)
  assert.equal((await request(a,"objects")).revision,prior)
  const noDelta = {operation_id:"no-delta",version:1,kind:"cluster",edited:[id],linked:[]}
  for (const events of [receipts, reader.receipts]) {
    assert.deepEqual(events.filter((event:any) => event.operation_id==="no-delta"),[noDelta])
  }
  assert.deepEqual(new Set(reader.receipts),new Set(receipts))
  const counts = await db.query("SELECT count(*) AS n FROM rt_updates WHERE board_id=$1",[board])
  assert.ok(Number(counts.rows[0].n) < config.compactEvery)
  const fresh = await boot()
  assert.equal((await request(fresh,"objects")).objects.length,22)
  assert.deepEqual(await request(fresh,"objects/"+id),{...sticky,id,x:80,text:"Reviewed"})
  // A replica with a cold cache must not overwrite a more recent layout.
  const conflict = await fetch(fresh+"/internal/boards/"+board+"/ai/redo",{
    method:"POST",headers:{"X-Internal-Secret":secret},
    body:JSON.stringify({operation_id:"edit",version:1})
  })
  assert.equal(conflict.status,409)
  assert.equal((await request(b,"objects")).objects.length,22)
  await request(b,"ai",{job_id:"cycle",generation:1,create:[{...sticky,id:"again"}]})
  await request(a,"ai/undo",{operation_id:"cycle",version:0})
  const redos=await Promise.all([fresh,b].map(host=>request(host,"ai/redo",{operation_id:"cycle",version:1})))
  assert.equal(redos.filter(r=>r.undo?.redo).length,1)
  await waitFor(()=>receipts.length===6 && reader.receipts.length===6)
  // A local redo can beat a remote undo waiting on replica catch-up. The
  // editor uses operation versions, so check both payloads and both docs.
  const cycle = {operation_id:"cycle",kind:"edit",edited:[],linked:[]}
  for (const events of [receipts, reader.receipts]) {
    assert.deepEqual(new Set(events.slice(4)),new Set([
      {...cycle,version:1}, {...cycle,version:2,redo:true}
    ]))
  }
  await waitFor(()=>objects(doc).has("again") && objects(reader.doc).has("again"))
  const staleUndo = await fetch(a+"/internal/boards/"+board+"/ai/undo",{
    method:"POST",headers:{"X-Internal-Secret":secret},body:JSON.stringify({operation_id:"cycle",version:0})
  })
  assert.equal(staleUndo.status,409)
  assert.equal((await request(a,"objects")).objects.length,23)
  await request(fresh,"ai/undo",{operation_id:"cycle",version:2})
  assert.equal((await request(b,"objects")).objects.length,22)
  const clients = await Promise.all(Array.from({length:10}, (_,i) => connect(i%2?a:b,"editor")))
  for (const [i,client] of clients.entries()) {
    const before = Y.encodeStateVector(client.doc)
    client.doc.transact(() => {
      createObject(client.doc,{...sticky,id:"parallel_"+i})
      const text = objects(client.doc).get(id)!.get("text") as Y.Text
      text.insert(0,String(i))
    })
    client.ws.send(frame(out => sync.writeUpdate(out,Y.encodeStateAsUpdate(client.doc,before))))
  }
  await waitFor(() => clients.every(client => objects(client.doc).size === 32))
  const text = (doc:Y.Doc) => String(objects(doc).get(id)!.get("text"))
  for (const client of clients) {
    assert.equal(text(client.doc),text(clients[0].doc))
    assert.equal([...text(client.doc).slice(0,10)].sort().join(""),"0123456789")
  }
  const closed = once(ws,"close")
  const restore = await request(a,"versions/"+version+"/restore",{})
  assert.equal(restore.generation,2)
  assert.deepEqual(await request(b,"state"),{generation:2})
  assert.equal((await closed)[0],4409)
  assert.equal((await request(b,"objects")).objects.length,2)
  assert.deepEqual((await request(b,"ai")).operations,[])
  const history = (await request(b,"versions")).versions
  const previous = history.find((v:any) => v.name==="Before restore")
  assert.equal((await request(a,"versions/"+previous.id)).objects.length,32)
  const stale = new WebSocket(a.replace("http://","ws://")+"/ws/"+board+"?token=owner&generation=1")
  assert.equal((await once(stale,"close"))[0],4409)
})
