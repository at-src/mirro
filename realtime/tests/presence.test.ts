import test from "node:test"
import assert from "node:assert/strict"
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness"
import * as Y from "yjs"
import { relayPresence } from "../src/server.js"

test("only writers can relay bounded preview geometry and clearing removes it", t => {
  const local = new Awareness(new Y.Doc())
  const room = new Awareness(new Y.Doc())
  t.after(() => { local.doc.destroy(); room.doc.destroy() })
  const peer: Parameters<typeof relayPresence>[0] = {
    principal: { role:"editor", user:{ id:"a",name:"Editor" } }
  }
  const send = (preview?:unknown) => {
    local.setLocalState({cursor:{x:1,y:2},preview})
    relayPresence(peer,room,encodeAwarenessUpdate(local,[local.clientID]))
    return room.states.get(local.clientID)?.preview
  }
  const rect = {type:"rect",x:3,y:4,w:20,h:10}
  assert.deepEqual(send([{...rect,text:"private",id:"local"}]),[rect])
  assert.equal(send(),undefined)
  assert.equal(send(Array(13).fill(rect)),undefined)
  assert.equal(send([{...rect,w:-1}]),undefined)
  assert.equal(send([{...rect,x:1e12}]),undefined)
  assert.equal(send([{...rect,type:"unknown"}]),undefined)
  for (const role of ["viewer","commenter"] as const) {
    peer.principal.role = role
    assert.equal(send([rect]),undefined)
  }
})

test("replica presence queries skip clock zero until a real announcement", t => {
  const local = new Awareness(new Y.Doc())
  const room = new Awareness(new Y.Doc())
  t.after(() => { local.doc.destroy(); room.doc.destroy() })
  const peer: Parameters<typeof relayPresence>[0] = {
    principal: { role: "editor", user: { id: "a", name: "Editor" } }
  }
  const send = () => relayPresence(peer, room, encodeAwarenessUpdate(local, [local.clientID]))
  const query = () => encodeAwarenessUpdate(room, peer.clientId === undefined ? [] : [peer.clientId])
  send()
  assert.doesNotThrow(query)
  assert.equal(peer.clientId, undefined)
  local.setLocalState({cursor: {x: 3, y: 4}})
  send()
  assert.equal(peer.clientId, local.clientID)
  assert.doesNotThrow(query)
  assert.equal(room.states.get(local.clientID)?.user.name, "Editor")
})
