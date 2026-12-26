// Run in a separate process so we use the web application's own copy of Yjs.
// Invoked by integration.test.ts when dependencies in ../web are installed.
import {createRequire} from "node:module"
import {setTimeout as sleep} from "node:timers/promises"
import assert from "node:assert/strict"
import {WebSocket} from "ws"

const fromWeb = createRequire(new URL("../../web/package.json",import.meta.url))
const Y = fromWeb("yjs")
const { WebsocketProvider } = fromWeb("y-websocket")
const [a,b,board] = process.argv.slice(2)

function connect(url, token) {
  const doc = new Y.Doc()
  const objects = doc.getMap("objects")
  const provider = new WebsocketProvider(url.replace("http://","ws://")+"/ws",board,doc,{
    params:{token,generation:"1"},WebSocketPolyfill:WebSocket,disableBc:true,connect:false,
  })
  provider.awareness.setLocalStateField("user",{name:token,color:"#333"})
  provider.connect()
  return {doc,objects,provider}
}

async function waitFor(check) {
  for (let i=0; i<150; i++) {
    if (check()) return
    await sleep(30)
  }
  assert.fail("y-websocket client did not converge")
}

const left = connect(a,"editor")
const right = connect(b,"viewer")
try {
  await waitFor(() => left.provider.synced && right.provider.synced && right.objects.has("browser"))
  await waitFor(() => right.provider.awareness.states.has(left.doc.clientID))
  const item = left.objects.get("browser")
  item.set("x",97)
  await waitFor(() => right.objects.get("browser").get("x") === 97)
  left.provider.disconnect()
  item.set("x",101)
  left.provider.connect()
  await waitFor(() => left.provider.synced && right.objects.get("browser").get("x") === 101)
  if (process.env.TEST_IDLE === "true") {
    let disconnects=0
    for (const {provider} of [left,right]) provider.on("connection-close", () => disconnects++)
    await sleep(35000)
    assert.equal(disconnects,0)
  }
} finally {
  for (const {doc,provider} of [left,right]) {
    provider.destroy()
    doc.destroy()
  }
}
