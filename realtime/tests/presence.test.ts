import test from "node:test"
import assert from "node:assert/strict"
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness"
import * as Y from "yjs"
import { relayPresence } from "../src/server.js"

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
