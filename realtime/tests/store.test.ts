import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { Pool } from "pg"
import * as Y from "yjs"
import { applyBrowserUpdate, createObject, Fault, objects, readAll } from "../src/document.js"
import { Store, load } from "../src/store.js"
import { databaseFixture } from "./database.js"
import { replayPackets } from "../src/server.js"
import * as dec from "lib0/decoding"
import * as sync from "y-protocols/sync"

const options = { skip: !process.env.TEST_DATABASE_URL, timeout:60_000 }
const note = {type:"sticky",x:10,y:5,w:100,h:100,text:"base"}
const conflict = (e: unknown) => e instanceof Fault && e.status === 409
const missing = (e: unknown) => e instanceof Fault && e.status === 404

async function fixture(t: TestContext) {
  const replicas: Store[] = []
  t.after(async () => { await Promise.all(replicas.map(s => s.close())) })
  const {db, database} = await databaseFixture(t)
  async function start() {
    const pool = new Pool({connectionString:database,max:2,connectionTimeoutMillis:5000})
    const replica = new Store(pool, () => {}, 9)
    replicas.push(replica)
    await replica.init()
    return replica
  }
  return {db,start}
}

test("cold socket replay sends the checkpoint and tail once, only for the requested generation",options,async t=>{
  const {start} = await fixture(t)
  const writer = await start()
  assert.deepEqual(await writer.bootstrap("replay"),{generation:1})
  for (let i=0; i<12; i++) {
    await writer.run("replay",tx => tx.doc.transact(() => createObject(tx.doc,{...note,id:"n"+i})))
  }
  const stale = await start()
  let leaked = false
  await assert.rejects(stale.run("replay",()=>{},2,()=>{ leaked = true }), conflict)
  assert.equal(leaked,false)
  const fresh = await start()
  const client = load()
  t.after(()=>client.destroy())
  const steps: number[] = []
  await fresh.run("replay",tx => {
    assert.equal(objects(client).size,12)
    assert.deepEqual(readAll(client),readAll(tx.doc))
  },1,updates => replayPackets(updates,bytes => {
    const input = dec.createDecoder(bytes)
    assert.equal(dec.readVarUint(input),0)
    steps.push(dec.readVarUint(input))
    sync.readSyncStep2(input,client,"test")
  }))
  assert.deepEqual(steps,[2,2,2,1])
  await fresh.run("replay",()=>{},1,()=>assert.fail("warm connection should use a diff"))
  const bootstrap = await writer.bootstrap("replay")
  assert.equal(bootstrap.generation,1)
  const http = load()
  t.after(()=>http.destroy())
  for (const encoded of bootstrap.updates ?? []) Y.applyUpdate(http,Buffer.from(encoded,"base64"))
  assert.deepEqual(readAll(http),readAll(client))
  const v = await writer.run("replay",tx=>tx.saveVersion("saved"))
  await writer.run("replay",tx=>tx.restore(v.id))
  const restored = await writer.bootstrap("replay")
  assert.equal(restored.generation,2)
  assert.equal(restored.updates?.length,1)
})

test("a rejected first operation cannot leave a cached generation without a durable row",options,async t=>{
  const {db,start} = await fixture(t)
  const store = await start()
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(store.run("new", () => { throw new Fault(422,"Invalid object") }),
      (e: unknown) => e instanceof Fault && e.status === 422)
    assert.equal((await db.query("SELECT * FROM rt_boards")).rowCount,0)
  }
  await store.run("new", tx => createObject(tx.doc,note))
  const reader = await start()
  assert.equal(await reader.run("new", tx => readAll(tx.doc)[0].text),"base")
})

test("three replicas, twelve disconnected editors, concurrent writes and repeated compaction converge",options,async t=>{
  const {db,start} = await fixture(t)
  const replicas = await Promise.all([start(), start(), start()])
  const board = "busy"
  const snapshot = await replicas[0].run(board, tx => {
    tx.doc.transact(() => createObject(tx.doc,{...note,id:"original"}))
    return Y.encodeStateAsUpdate(tx.doc)
  })
  // Each editor has independent causal order. Deliver each user's ten
  // batches via alternating replicas, without Pub/Sub or a shared cache.
  await Promise.all(Array.from({length:12},async (_,client)=>{
    const doc = load(snapshot)
    for (let batch=0;batch<10;batch++) {
      const vector = Y.encodeStateVector(doc)
      doc.transact(()=>{
        const id = "note_"+client+"_"+batch
        createObject(doc,{...note,id})
        const text = objects(doc).get("original")!.get("text") as Y.Text
        text.insert(0,String.fromCharCode(65+client))
      })
      const delta = Y.encodeStateAsUpdate(doc,vector)
      await replicas[(client+batch)%replicas.length].run(board, tx => applyBrowserUpdate(tx.doc,delta),1)
      if (batch===9) await replicas[0].run(board, tx => applyBrowserUpdate(tx.doc,delta),1)
    }
    doc.destroy()
  }))
  const {rows:[head]} = await db.query("SELECT checkpoint,seq FROM rt_boards WHERE board_id=$1",[board])
  assert.deepEqual(head,{checkpoint:117,seq:121})
  const tail = await db.query("SELECT seq FROM rt_updates WHERE board_id=$1 ORDER BY seq",[board])
  assert.deepEqual(tail.rows.map(row=>row.seq),[118,119,120,121])
  // Hundreds of redundant and reordered wakeups must leave the head intact.
  await Promise.all(Array.from({length:500},(_,i)=>replicas[1].refresh(board,{generation:1,seq:121-i%100})))
  const stores = [...replicas,await start()]
  const results = await Promise.all(stores.map(r => r.run(board, tx => {
    const all = readAll(tx.doc)
    return all.sort((a,b)=>a.id.localeCompare(b.id))
  })))
  for (const result of results) {
    assert.equal(result.length,121)
    assert.deepEqual(result,results[0])
    const text = result.find(item=>item.id==="original")!.text
    assert.equal(text.length,124)
    for (const ch of "ABCDEFGHIJKL") assert.equal(text.split(ch).length,11)
  }
})

test("restore races serialize and reject old generations, including queued stale writes",options,async t=>{
  const {start} = await fixture(t)
  const [a,b] = await Promise.all([start(),start()])
  const board = "restore"
  const first = await a.run(board,tx=>{
    tx.doc.transact(()=>createObject(tx.doc,{...note,id:"one"}))
    return tx.saveVersion("one")
  })
  const second = await b.run(board,tx=>{
    tx.doc.transact(()=>createObject(tx.doc,{...note,id:"two"}))
    return tx.saveVersion("two")
  })
  const queued = a.run(board,tx=>tx.restore(first.id))
  const stale = a.run(board,tx=>tx.doc.transact(()=>createObject(tx.doc,{...note,id:"stale"})),1)
  await Promise.all([queued,assert.rejects(stale,conflict)])
  const results = await Promise.all(Array.from({length:8},async (_,i)=>{
    const source = i%2 ? first : second
    const result = await (i%2?a:b).run(board,tx=>tx.restore(source.id))
    return { ...result, size: i%2 ? 1 : 2 }
  }))
  results.sort((a,b)=>a.generation-b.generation)
  assert.deepEqual(results.map(r=>r.generation),[3,4,5,6,7,8,9,10])
  await assert.rejects(b.run(board,()=>{},9),conflict)
  for (const store of [a,b,await start()]) {
    await store.run(board,async tx=>{
      assert.equal(tx.generation,10)
      assert.equal(tx.revision,0)
      assert.equal(objects(tx.doc).size,results.at(-1)!.size)
      assert.equal(objects(tx.doc).has("stale"),false)
      const {versions} = await tx.versions()
      assert.equal(versions.filter(row=>row.name==="Before restore").length,9)
    })
  }
})

for (const mode of ["before","after"] as const) {
  test("deleting a board cascades with API migration "+mode+" realtime startup",options,async t=>{
    const {db,start} = await fixture(t)
    const migrate = () => db.query("CREATE TABLE boards(id text PRIMARY KEY)")
    if (mode==="before") await migrate()
    const [a,b] = await Promise.all([start(),start()])
    if (mode==="after") await migrate()
    await Promise.all([a.ensureLinked(),b.ensureLinked()])
    const board = "deletable"
    await db.query("INSERT INTO boards(id) VALUES ($1)",[board])
    await a.run(board,tx=>tx.doc.transact(()=>createObject(tx.doc,note)))
    await b.run(board,tx=>tx.record("job",[]))
    await db.query("DELETE FROM boards WHERE id=$1",[board])
    await assert.rejects(a.run(board,tx=>tx.revision),missing)
    const fresh = await start()
    await assert.rejects(fresh.run(board,tx=>tx.revision),missing)
    for (const table of ["rt_boards","rt_updates","rt_versions","rt_ai"]) {
      assert.equal((await db.query("SELECT * FROM "+table)).rowCount,0)
    }
  })
}
