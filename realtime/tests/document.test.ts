import test from "node:test"
import assert from "node:assert/strict"
import * as Y from "yjs"
import { applyBrowserUpdate, createObject, objects, patchObject, readAll, applyEdit, parseEdit, undoEdit } from "../src/document.js"
import { load } from "../src/store.js"

const sticky = { id:"abc",type:"sticky",x:1,y:2,w:180,h:160,text:"Draft" }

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
