import test from "node:test"
import assert from "node:assert/strict"
import * as Y from "yjs"
import { applyBrowserUpdate, createObject, objects, patchObject, readAll, applyEdit, parseEdit, rebaseUndo, undoEdit, undoWithReplay, redoEdit } from "../src/document.js"
import { load } from "../src/store.js"

const sticky = { id:"abc",type:"sticky",x:1,y:2,w:180,h:160,text:"Draft" }

test("Summary redo preserves a later edit, reattaches the text and refreshes only recreated identities",()=>{
  const doc=load()
  const inverse=doc.transact(()=>applyEdit(doc,parseEdit({job_id:"summary",generation:1,create:[
    {...sticky,id:"frame",type:"frame"},{...sticky,type:"text",frameId:"frame"}
  ]})))
  const [frame,label]=inverse.map(o=>o.identity)
  patchObject(doc,sticky.id,{w:260,h:312})
  const {plan}=doc.transact(()=>undoWithReplay(doc,inverse))
  patchObject(doc,sticky.id,{text:"later"})
  const reloaded=load(Y.encodeStateAsUpdate(doc))
  reloaded.transact(()=>redoEdit(reloaded,inverse,JSON.parse(JSON.stringify(plan))))
  assert.notEqual(inverse[0].identity,frame)
  assert.equal(inverse[1].identity,label)
  const text=objects(reloaded).get(sticky.id)!
  assert.equal(text.get("frameId"),"frame")
  assert.equal(text.get("w"),260)
  assert.equal(text.get("h"),312)
  assert.equal(String(text.get("text")),"later")
  assert.deepEqual(reloaded.transact(()=>undoWithReplay(reloaded,inverse)).result.edited,[sticky.id])
  assert.equal(objects(reloaded).size,1)
  assert.equal(text.has("frameId"),false)
})

test("Shared redo refuses to overwrite newer layout or a reused ID and never recreates a manual deletion",()=>{
  const doc=load()
  createObject(doc,sticky)
  const inverse=doc.transact(()=>applyEdit(doc,parseEdit({job_id:"cluster",generation:1,
    update:[{id:sticky.id,x:300,frameId:"group"}],
    create:[{...sticky,id:"group",type:"frame"},{...sticky,id:"deleted",type:"frame"}]
  })))
  objects(doc).delete("deleted")
  const {plan}=doc.transact(()=>undoWithReplay(doc,inverse))
  const replay=()=>doc.transact(()=>redoEdit(doc,inverse,plan))
  patchObject(doc,sticky.id,{x:401})
  assert.throws(replay,/overwrite/)
  assert.equal(objects(doc).has("group"),false)
  assert.equal(objects(doc).get(sticky.id)!.get("x"),401)
  patchObject(doc,sticky.id,{x:sticky.x,text:"keep me"})
  createObject(doc,{...sticky,id:"group"})
  assert.throws(replay,/overwrite/)
  objects(doc).delete("group")
  replay()
  assert.equal(objects(doc).has("deleted"),false)
  assert.equal(String(objects(doc).get(sticky.id)!.get("text")),"keep me")
  assert.equal(objects(doc).get(sticky.id)!.get("frameId"),"group")
})

test("connector boundary positions survive sync and compaction, invalid angles are rejected", () => {
  const doc = load()
  const edge = {...sticky,type:"connector",from:"a",to:"b",fromAngle:-0.81,toAngle:Math.PI}
  createObject(doc,edge)
  const peer = load()
  applyBrowserUpdate(peer,Y.encodeStateAsUpdate(doc))
  assert.deepEqual(readAll(load(Y.encodeStateAsUpdate(peer))),[edge])
  assert.throws(()=>patchObject(peer,edge.id,{fromAngle:4}))
  objects(doc).get(edge.id)!.set("toAngle",Infinity)
  assert.throws(()=>applyBrowserUpdate(load(),Y.encodeStateAsUpdate(doc)))
})

test("text auto width survives browser sync and explicit widths disable it", () => {
  const client = load(), server = load()
  createObject(client, {...sticky, type:"text", autoWidth:true})
  applyBrowserUpdate(server, Y.encodeStateAsUpdate(client))
  const item = objects(server).get("abc")!
  assert.equal(item.get("autoWidth"), true)
  patchObject(server, "abc", {w:100})
  assert.equal(item.get("autoWidth"), false)
  assert.throws(()=>patchObject(server, "abc", {autoWidth:"false"}))
})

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

test("plain text round-trips UTF-8 and rejects NUL and lone surrogates", () => {
  const doc = load()
  for (const text of ["bad\uD800","\uDC00bad","a\0b"]) {
    assert.throws(()=>createObject(doc,{...sticky,text}),/Invalid Unicode/)
    assert.equal(objects(doc).size,0)
  }
  const text = "日本語 👩‍💻"
  createObject(doc,{...sticky,text})
  assert.throws(()=>patchObject(doc,"abc",{text:"\uD800"}),/Invalid Unicode/)
  const reader = load()
  applyBrowserUpdate(reader,Y.encodeStateAsUpdate(doc))
  assert.deepEqual(readAll(reader),[{...sticky,text}])
})

test("browser updates reject hidden rich content and type changes", () => {
  const doc = load()
  createObject(doc,sticky)
  const base = Y.encodeStateAsUpdate(doc)
  const mutations: ((text:Y.Text)=>void)[] = [
    text => text.format(0,2,{bold:true}),
    text => text.setAttribute("style","hidden"),
    text => text.insertEmbed(0,{image:"hidden"})
  ]
  for (const mutate of mutations) {
    const client = load(base)
    mutate(objects(client).get("abc")!.get("text") as Y.Text)
    assert.throws(()=>applyBrowserUpdate(load(base),Y.encodeStateAsUpdate(client)),/Expected plain text/)
  }
  const changed = load(base)
  objects(changed).get("abc")!.set("type","frame")
  assert.throws(()=>applyBrowserUpdate(load(base),Y.encodeStateAsUpdate(changed)),/Cannot change type/)
  const array = new Y.Doc()
  array.getArray("objects").push(["unexpected"])
  assert.throws(()=>applyBrowserUpdate(load(),Y.encodeStateAsUpdate(array)),/Unexpected document root/)
})

test("undo cannot reattach a note to a frame deleted during clustering", () => {
  const doc = load()
  createObject(doc,{...sticky,id:"original",type:"frame"})
  createObject(doc,{...sticky,frameId:"original"})
  const edit = parseEdit({job_id:"job",generation:1,
    create:[{...sticky,id:"cluster",type:"frame"}],update:[{id:"abc",frameId:"cluster"}]})
  const inverse = doc.transact(()=>applyEdit(doc,edit))
  objects(doc).delete("original")
  doc.transact(()=>undoEdit(doc,inverse))
  assert.deepEqual(readAll(doc),[sticky])
})

test("undo three overlapping clusters in either order and retain interleaved human edits", () => {
  for (const order of [[0,1,2],[1,0,2],[2,1,0],[0,2,1],[1,2,0],[2,0,1]]) {
    const doc = load()
    createObject(doc,sticky)
    const records = ["A","B","C"].map((frameId,i)=>{
      if (i===1) patchObject(doc,"abc",{x:210})
      return doc.transact(()=>applyEdit(doc,parseEdit({
        generation:1,job_id:frameId,create:[{...sticky,id:frameId,type:"frame"}],
        update:[{id:"abc",frameId,x:100+i,y:200}]
      })))
    })
    patchObject(doc,"abc",{text:"Reviewed"})
    const active = new Set([0,1,2])
    for (const i of order) {
      active.delete(i)
      for (const j of active) if (j>i) rebaseUndo(records[i],records[j])
      doc.transact(()=>undoEdit(doc,records[i]))
      const top = Math.max(...active)
      if (top >= 0) {
        const current = objects(doc).get("abc")!
        assert.equal(current.get("frameId"),"ABC"[top])
        assert.equal(current.get("y"),200)
      }
    }
    assert.deepEqual(readAll(doc),[{...sticky,x:210,text:"Reviewed"}])
    doc.destroy()
  }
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
    assert.deepEqual(undoEdit(doc,inverse),{kind:"summary",edited:["summary"],linked:["node"]})
  })
  assert.equal(objects(doc).get("summary")!.has("frameId"),false)
  assert.equal(objects(doc).has("frame"),false)
  assert.equal(objects(doc).has("node"),true)
})

test("Undo reports edited shapes once and clears invalid references on retained arrows",()=>{
  const doc=load()
  const inverse=doc.transact(()=>applyEdit(doc,parseEdit({job_id:"diagram",generation:1,create:[
    {...sticky,id:"start",type:"rect"},{...sticky,id:"end",type:"ellipse"},
    {...sticky,id:"arrow",type:"connector",from:"start",to:"end",toAngle:0}
  ]})))
  doc.transact(()=>{
    patchObject(doc,"start",{text:"new name",x:900})
    patchObject(doc,"arrow",{color:"#6545ed"})
    objects(doc).delete("end")
    const result=undoEdit(doc,inverse)
    assert.deepEqual(result.edited.sort(),["arrow","start"])
    assert.deepEqual(result.linked,[])
    assert.equal(result.kind,"diagram")
    const arrow=objects(doc).get("arrow")!
    assert.equal(arrow.has("to"),false)
    assert.equal(arrow.has("toAngle"),false)
    assert.equal(arrow.get("from"),"start")
  })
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
