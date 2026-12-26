import test from "node:test"
import assert from "node:assert/strict"
import * as Y from "yjs"
import { applyBrowserUpdate, createObject, objects, patchObject, readAll, applyEdit, parseEdit, undoEdit } from "../src/document.js"
import { load } from "../src/store.js"

const sticky = { id:"abc",type:"sticky",x:1,y:2,w:180,h:160,text:"Draft" }

test("a delta on a 2,000-object board inspects only its changed object", () => {
  const client = load()
  client.transact(()=>{
    for(let i=0;i<2000;i++) createObject(client,{...sticky,id:"n"+i})
  })
  const server = load(Y.encodeStateAsUpdate(client))
  const entries = objects(server)
  const before = Y.encodeStateVector(server)
  // Guard the public enumeration APIs, independent of host speed or load.
  const unexpected = () => { throw new Error("whole-board iteration") }
  entries.entries = entries.keys = entries.values = entries.forEach = entries.toJSON = unexpected
  entries[Symbol.iterator] = unexpected
  client.transact(()=>patchObject(client,"n1000",{x:32}))
  applyBrowserUpdate(server,Y.encodeStateAsUpdate(client,before))
  assert.equal(entries.get("n1000")?.get("x"),32)
})

test("the wire schema validates styling and IDs as well as coordinates", () => {
  const client = load()
  client.transact(()=>createObject(client,sticky))
  const bad = {fontSize:"not a number"}
  assert.throws(()=>patchObject(client,"abc",bad))
  assert.throws(()=>patchObject(client,"abc",{id:"another"}))
  objects(client).get("abc")!.set("fontSize",bad.fontSize)
  assert.throws(()=>applyBrowserUpdate(load(),Y.encodeStateAsUpdate(client)))
})

test("Shared undo detaches retained text and protects human connector endpoints", () => {
  const doc = load()
  const edit = parseEdit({job_id:"summary",generation:1,create:[
    {...sticky,id:"frame",type:"frame"},
    {...sticky,id:"summary",type:"text",frameId:"frame"},
    {...sticky,id:"node",type:"rect"}
  ]})
  const inverse = doc.transact(() => applyEdit(doc, edit))
  doc.transact(() => {
    patchObject(doc,"summary",{text:"edited by hand"})
    createObject(doc,{...sticky,id:"edge",type:"connector",from:"summary",to:"node"})
    undoEdit(doc,inverse)
  })
  assert.equal(objects(doc).get("summary")!.has("frameId"),false)
  assert.equal(objects(doc).has("frame"),false)
  assert.equal(objects(doc).has("node"),true)
})

test("HTTP replacement retains Y.Text identity for independent offline range edits", () => {
  const a = load()
  a.transact(() => createObject(a,{...sticky,text:"abc"}))
  const b = load(Y.encodeStateAsUpdate(a))
  a.transact(() => patchObject(a,"abc",{text:"Xbc"}))
  b.transact(() => patchObject(b,"abc",{text:"abY"}))
  applyBrowserUpdate(a,Y.encodeStateAsUpdate(b))
  applyBrowserUpdate(b,Y.encodeStateAsUpdate(a))
  assert.equal(readAll(a)[0].text,"XbY")
  assert.deepEqual(readAll(b),readAll(a))
  for (const text of ["a😀z","a😃z","a🌃z","","restored"]) {
    a.transact(() => patchObject(a,"abc",{text}))
    assert.equal(readAll(a)[0].text,text)
  }
})

test("Invalid root entries are rejected, ordinary object deletion is accepted", () => {
  for (const bad of [null,0,false,""]) {
    const sender = load()
    sender.getMap("objects").set("a",bad)
    assert.throws(() => applyBrowserUpdate(load(),Y.encodeStateAsUpdate(sender)),/Invalid object structure/)
  }
  const original = load()
  original.transact(() => createObject(original,sticky))
  const copy = load(Y.encodeStateAsUpdate(original))
  objects(copy).delete("abc")
  applyBrowserUpdate(original,Y.encodeStateAsUpdate(copy))
  assert.deepEqual(readAll(original),[])
})

test("Shared AI undo survives compaction and protects a replacement with the original ID", () => {
  const doc = load()
  const edit = parseEdit({job_id:"job",generation:1,create:[sticky,{...sticky,id:"delete-me"}]})
  const inverse = doc.transact(() => applyEdit(doc,edit))
  const fresh = load(Y.encodeStateAsUpdate(doc))
  fresh.transact(() => {
    objects(fresh).delete("abc")
    createObject(fresh,sticky)
    undoEdit(fresh,JSON.parse(JSON.stringify(inverse)))
  })
  assert.deepEqual(readAll(fresh),[sticky])
})

test("Undoing a user's move preserves remote edits and redo converges", () => {
  const a = load()
  a.transact(() => createObject(a,sticky))
  const b = load(Y.encodeStateAsUpdate(a))
  const undo = new Y.UndoManager(objects(a), {trackedOrigins:new Set([null])})
  a.transact(() => patchObject(a,"abc",{x:33}))
  b.transact(() => patchObject(b,"abc",{text:"A collaborator"}))
  Y.applyUpdate(a,Y.encodeStateAsUpdate(b),"remote")
  undo.undo()
  applyBrowserUpdate(b,Y.encodeStateAsUpdate(a))
  assert.deepEqual(readAll(b),[{...sticky,text:"A collaborator"}])
  undo.redo()
  applyBrowserUpdate(b,Y.encodeStateAsUpdate(a))
  assert.deepEqual(readAll(b),[{...sticky,x:33,text:"A collaborator"}])
  undo.destroy()
})

test("Concurrent offline edits to different properties merge", () => {
  const origin = load()
  origin.transact(() => createObject(origin,sticky))
  const left = load(Y.encodeStateAsUpdate(origin))
  const right = load(Y.encodeStateAsUpdate(origin))
  left.transact(() => patchObject(left,"abc",{x:4}))
  right.transact(() => patchObject(right,"abc",{text:"Ready"}))
  applyBrowserUpdate(left,Y.encodeStateAsUpdate(right))
  applyBrowserUpdate(right,Y.encodeStateAsUpdate(left))
  assert.deepEqual(readAll(left), [{ ...sticky,x:4,text:"Ready" }])
  assert.deepEqual(readAll(right), readAll(left))
})

test("Concurrent text insertion retains both participants' characters", () => {
  const a = load()
  a.transact(() => createObject(a,sticky))
  const b = load(Y.encodeStateAsUpdate(a))
  for (const [doc,symbol] of [[a,"X"],[b,"Y"]] as const) {
    const text = objects(doc).get("abc")!.get("text") as Y.Text
    text.insert(0,symbol)
  }
  applyBrowserUpdate(a,Y.encodeStateAsUpdate(b))
  applyBrowserUpdate(b,Y.encodeStateAsUpdate(a))
  assert.deepEqual(readAll(a),readAll(b))
  assert.match(readAll(a)[0].text,/^(XY|YX)Draft$/)
})

test("AI undo keeps subsequent changes to existing and generated objects", () => {
  const doc = load()
  doc.transact(() => createObject(doc,sticky))
  const edit = parseEdit({ job_id:"job",generation:1,
    create:[{...sticky,id:"new"},{...sticky,id:"untouched"}],
    update:[{id:"abc",x:5,y:6,frameId:"frame"}] })
  const inverse = doc.transact(() => applyEdit(doc,edit))
  doc.transact(() => {
    patchObject(doc,"abc",{x:7})
    patchObject(doc,"new",{text:"Human"})
    undoEdit(doc,inverse)
  })
  assert.deepEqual(readAll(doc),[{...sticky,x:7},{...sticky,id:"new",text:"Human"}])
})
