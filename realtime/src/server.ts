import { createServer } from "node:http"
import { randomUUID } from "node:crypto"
import { Pool } from "pg"
import { Redis } from "ioredis"
import { WebSocket, WebSocketServer } from "ws"
import { z } from "zod"
import * as Y from "yjs"
import * as enc from "lib0/encoding"
import * as dec from "lib0/decoding"
import * as sync from "y-protocols/sync"
import * as awareness from "y-protocols/awareness"
import { Store, type Notice } from "./store.js"
import { applyBrowserUpdate, Fault } from "./document.js"
import { router } from "./routes.js"

type Config = { database: string, redis: string, api: string, secret: string, compactEvery?: number }
const principalSchema = z.object({
  role: z.enum(["owner","editor","commenter","viewer"]),
  user: z.object({ id: z.string().min(1), name: z.string().min(1) })
})
type Principal = z.infer<typeof principalSchema>
type Peer = {
  socket: WebSocket, token: string, board: string, generation: number,
  principal: Principal, alive: boolean, clientId?: number, undoNotices: boolean, discussionNotices: boolean,
}
type Room = { peers: Set<Peer>; presence: awareness.Awareness }

const writer = (principal: Principal) => ["owner", "editor"].includes(principal.role)
// Presence carries bounded geometry only, never object contents or IDs.
const coordinate = z.number().finite().min(-1e9).max(1e9)
const draftShapes = z.array(z.object({
  type: z.enum(["sticky","rect","ellipse","text","connector","frame"]),
  x:coordinate, y:coordinate, w:coordinate, h:coordinate,
}).refine(r=>r.type==="connector" || (r.w>0 && r.h>0))).min(1).max(12)
function send(socket: WebSocket, bytes: Uint8Array) {
  if (socket.readyState !== WebSocket.OPEN) return
  if (socket.bufferedAmount > 16 * 1024 * 1024) socket.close(1013, "Backpressure")
  else socket.send(bytes)
}
function packet(type: number, write: (e: enc.Encoder) => void) {
  const out = enc.createEncoder()
  enc.writeVarUint(out, type)
  write(out)
  return enc.toUint8Array(out)
}
function presencePacket(bytes: Uint8Array) {
  return packet(1, out => enc.writeVarUint8Array(out, bytes))
}
// y-websocket sync packet, Step 1, one-byte state vector, zero clients.
const emptyHello = Buffer.from([0, sync.messageYjsSyncStep1, 1, 0])
export function replayPackets(updates: readonly Uint8Array[], write: (frame: Uint8Array) => void) {
  updates.forEach((update, i) => write(packet(0, out => {
    // Only the last frame can signal "synced" to y-websocket.
    enc.writeVarUint(out, i === updates.length - 1 ? sync.messageYjsSyncStep2 : sync.messageYjsUpdate)
    enc.writeVarUint8Array(out, update)
  })))
}
export function relayPresence(peer: Pick<Peer, "clientId" | "principal">, state: awareness.Awareness, bytes: Uint8Array) {
  const input = dec.createDecoder(bytes)
  if (bytes.length > 8192 || dec.readVarUint(input) !== 1) return
  const id = dec.readVarUint(input)
  const clock = dec.readVarUint(input)
  // Yjs ignores the initial clock-zero announcement. Claiming this ID
  // before Yjs records its metadata breaks a concurrent replica query.
  if (id > 0xffffffff || clock === 0 || clock > Number.MAX_SAFE_INTEGER - 1) return
  const raw = JSON.parse(dec.readVarString(input))
  if (raw !== null && typeof raw !== "object") return
  if (peer.clientId === undefined && !state.states.has(id)) peer.clientId = id
  if (peer.clientId !== id) return
  const preview = writer(peer.principal) && raw?.preview ? draftShapes.safeParse(raw.preview) : undefined
  const value = raw && {
    user: { ...peer.principal.user, color: typeof raw.user?.color === "string" && /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(raw.user.color) ? raw.user.color : undefined },
    cursor: raw.cursor && Number.isFinite(raw.cursor.x) && Number.isFinite(raw.cursor.y)
      ? {x: raw.cursor.x,y: raw.cursor.y} : null,
    preview: preview?.success ? preview.data : undefined,
  }
  const normalized = packet(1, e => {
    enc.writeVarUint(e, id)
    enc.writeVarUint(e, clock)
    enc.writeVarString(e, JSON.stringify(value))
  })
  awareness.applyAwarenessUpdate(state, normalized, peer)
}

export async function createRealtime(config: Config) {
  if (!config.secret) throw new Error("INTERNAL_SECRET is required")
  if (!config.database) throw new Error("DATABASE_URL is required")
  const instance = randomUUID()
  const rooms = new Map<string, Room>()
  const drains = new Set<Promise<void>>()
  const pool = new Pool({
    connectionString: config.database, connectionTimeoutMillis: 5000,
    statement_timeout: 15000, idle_in_transaction_session_timeout: 20000,
  })
  pool.on("error", error => console.error("Idle database connection closed", error.message))
  // Redis Pub/Sub spans logical databases. Scope the channel to the DB.
  const topic = "mirro:realtime:v1:" + (new URL(config.redis).pathname.slice(1) || "0")
  const pub = new Redis(config.redis, { lazyConnect:true, enableOfflineQueue:false })
  // Subscribe after INFO/SELECT have finished. An early SUBSCRIBE on a
  // connecting client can put its startup checks into subscriber mode.
  const sub = new Redis(config.redis, { lazyConnect:true, autoResubscribe:false })
  for (const client of [pub,sub]) client.on("error", error => console.warn("Redis unavailable", error.message))
  const publish = (event: object) => {
    if (pub.status === "ready")
      void pub.publish(topic, JSON.stringify({ instance, ...event })).catch(() => {})
  }

  // Server-only y-websocket extension. Never replay UI feedback on join.
  function announceUndo({board,generation,undo}:Notice) {
    const room = rooms.get(board)
    if (!room || !undo) return
    const bytes = packet(4, out=>enc.writeVarString(out,JSON.stringify(undo)))
    for (const peer of room.peers) {
      if (peer.generation===generation && peer.undoNotices) send(peer.socket,bytes)
    }
  }

  function notice(event: Notice, local: boolean) {
    const { board, generation, seq } = event
    const room = rooms.get(board)
    if (room) {
      const delta = event.delta
      const bytes = delta && packet(0, out => sync.writeUpdate(out, delta))
      for (const peer of room.peers) {
        if (peer.generation !== generation) peer.socket.close(4409, "Board restored")
        else if (bytes) send(peer.socket, bytes)
      }
    }
    // The durable changes still travel via the database. Only the watermark
    // and transient feedback travel over Redis.
    if (event.undo) announceUndo(event)
    if (local) publish({ board, generation, seq, undo:event.undo })
  }
  const store = new Store(pool, notice, config.compactEvery)
  try { await store.init() }
  catch (error) { await store.close(); throw error }
  const server = createServer(router(store, config.secret, instance))
  const ws = new WebSocketServer({ server, maxPayload: 8 * 1024 * 1024, perMessageDeflate:false })
  const failed = (error: unknown) => console.error("Reconciliation failed", error)
  sub.on("message", (_topic, message) => {
    try {
      const data = JSON.parse(message)
      // Private board data stays on the permission-checked HTTP endpoints.
      // A user on another board receives only the inbox invalidation bit.
      if (data.discussion && Array.isArray(data.recipients)) {
        const recipients=new Set(data.recipients)
        for (const [board, room] of rooms) {
          if (board!==data.board && !recipients.size) continue
          for (const peer of room.peers) {
            if (!peer.discussionNotices) continue
            const flags=(board===data.board ? 1 : 0) | (recipients.has(peer.principal.user.id) ? 2 : 0)
            if (flags) send(peer.socket,Uint8Array.of(5,flags))
          }
        }
        return
      }
      const room = rooms.get(data.board)
      if (!room || data.instance === instance) return
      if (data.awareness) {
        awareness.applyAwarenessUpdate(room.presence, Buffer.from(data.awareness, "base64"), "remote")
      } else if (data.query) {
        const ids = [...room.peers].flatMap(p => p.clientId === undefined ? [] : [p.clientId])
        if (ids.length) publish({ board:data.board, awareness: Buffer.from(awareness.encodeAwarenessUpdate(room.presence, ids)).toString("base64") })
      } else if (Number.isInteger(data.generation) && Number.isInteger(data.seq)) {
        void store.refresh(data.board, data).then(()=>{
          if (data.undo && rooms.get(data.board)===room) announceUndo(data)
        }).catch(failed)
      }
    } catch (err) { failed(err) }
  })
  sub.on("ready", () => { void sub.subscribe(topic).catch(failed) })
  void pub.connect().catch(failed)
  void sub.connect().catch(failed)

  function join(peer: Peer) {
    let room = rooms.get(peer.board)
    if (!room) {
      const presence = new awareness.Awareness(new Y.Doc())
      presence.setLocalState(null)
      room = { peers:new Set(), presence }
      rooms.set(peer.board, room)
      presence.on("update", ({ added, updated, removed }: Record<string, number[]>, origin: unknown) => {
        const delta = awareness.encodeAwarenessUpdate(presence, [...added,...updated,...removed])
        const bytes = presencePacket(delta)
        // y-websocket 2 uses the echo of its own periodic awareness refresh
        // as a heartbeat. A WebSocket-level ping alone won't reset its timer.
        for (const member of room!.peers) send(member.socket, bytes)
        if (origin !== "remote" && origin !== "timeout") {
          publish({ board:peer.board, awareness:Buffer.from(delta).toString("base64") })
        }
      })
      publish({ board:peer.board, query:true })
    }
    room.peers.add(peer)
    const ids = [...room.presence.states.keys()]
    if (ids.length) send(peer.socket, presencePacket(awareness.encodeAwarenessUpdate(room.presence, ids)))
  }

  function leave(peer: Peer) {
    const room = rooms.get(peer.board)
    if (!room?.peers.delete(peer)) return
    if (peer.clientId !== undefined) awareness.removeAwarenessStates(room.presence, [peer.clientId], peer)
    if (!room.peers.size) {
      rooms.delete(peer.board)
      room.presence.doc.destroy()
    }
  }

  async function access(board: string, token: string): Promise<Principal> {
    const response = await fetch(config.api + "/internal/boards/" + board + "/access", {
      headers: { Authorization: "Bearer " + token, "X-Internal-Secret":config.secret },
      signal: AbortSignal.timeout(6000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Fault(response.status >= 500 ? 503 : 403, "Access denied")
    }
    const parsed = principalSchema.safeParse(await response.json())
    if (!parsed.success) throw new Fault(403, "Invalid identity")
    return parsed.data
  }

  async function handle(peer: Peer, message: Uint8Array, replied = false) {
    const room = rooms.get(peer.board)
    if (!room || !room.peers.has(peer)) return
    const input = dec.createDecoder(message)
    const type = dec.readVarUint(input)
    if (type === 1 && peer.socket.readyState === WebSocket.OPEN)
      return relayPresence(peer, room.presence, dec.readVarUint8Array(input))
    if (type === 3) {
      send(peer.socket, presencePacket(awareness.encodeAwarenessUpdate(room.presence, [...room.presence.states.keys()])))
      return
    }
    if (type !== 0) return
    const step = dec.readVarUint(input)
    if (step === sync.messageYjsSyncStep1) {
      await store.run(peer.board, tx => {
        if (!replied) send(peer.socket, packet(0, out => sync.readSyncStep1(input, out, tx.doc)))
        if (writer(peer.principal)) send(peer.socket, packet(0, out => sync.writeSyncStep1(out, tx.doc)))
      }, peer.generation)
    } else if (step === sync.messageYjsSyncStep2 || step === sync.messageYjsUpdate) {
      // Both Step2 and Update carry writable state. Never call readSyncMessage
      // indiscriminately on a socket that is allowed only to read.
      if (!writer(peer.principal)) throw new Fault(403, "Read-only")
      const current = await access(peer.board, peer.token)
      if (!writer(current) || current.user.id !== peer.principal.user.id) throw new Fault(403, "Read-only")
      const update = dec.readVarUint8Array(input)
      try {
        await store.run(peer.board, tx => {
          tx.resetOnError = true
          applyBrowserUpdate(tx.doc, update)
        }, peer.generation)
      } catch (err) {
        if (!(err instanceof Fault) || err.status !== 428) throw err
        // A local edit may arrive before a reconnecting client's offline
        // dependencies. Recover through the provider's standard diff handshake.
        await store.run(peer.board, tx => {
          send(peer.socket, packet(0, out => sync.writeSyncStep1(out, tx.doc)))
        }, peer.generation)
      }
    }
  }

  ws.on("connection", (socket, req) => {
    socket.on("error", () => socket.terminate())
    if (!req.url?.startsWith("/ws/")) return socket.close(4403)
    const url = new URL(req.url, "http://localhost")
    const board = /^\/ws\/([\w-]{1,128})$/.exec(url.pathname)?.[1]
    const token = url.searchParams.get("token")
    const generation = Number(url.searchParams.get("generation"))
    const expectedRole = url.searchParams.get("role")
    if (!board || !token || token.length > 8192 || !Number.isSafeInteger(generation) || generation < 1) return socket.close(4403)
    let peer: Peer | undefined
    let pending = 0
    let frames = 0
    let rejected = false
    let firstHello: Buffer | undefined
    let replayed = false
    const reject = (err: unknown) => {
      rejected = true
      if (err instanceof Fault && err.status === 409) return socket.close(4409, "Board restored")
      if (err instanceof Fault && [403,404].includes(err.status)) return socket.close(4403, "Access denied")
      if (err instanceof z.ZodError || (err instanceof Fault && err.status === 422))
        return socket.close(4400, "Invalid board update")
      console.warn("WebSocket rejected message", err instanceof Error ? err.message : "unknown error")
      socket.close(1011, "Synchronization failed")
    }
    // Queue the initial sync frame during authentication rather than losing
    // frames sent by y-websocket immediately on connection.
    let queue = (async () => {
      const principal = await access(board, token)
      // An offline browser can reopen with a cached editor role. Require it
      // to refresh metadata before syncing if that role has since changed.
      // The hint never grants access. Every write still rechecks membership.
      if (expectedRole !== null && principal.role !== expectedRole)
        throw new Fault(403, "Permissions changed")
      await store.run(board, () => {
        if (socket.readyState !== WebSocket.OPEN) return
        peer = { socket, board, generation, token, principal, alive:true,
          discussionNotices:url.searchParams.get("discussionNotices")==="1",
          undoNotices:url.searchParams.get("undoNotices")==="1" }
        join(peer)
      }, generation, updates => {
        if (!firstHello || socket.readyState !== WebSocket.OPEN) return
        replayPackets(updates, frame => send(socket, frame))
        replayed = true
      })
    })().catch(reject)
    socket.on("message", (raw, binary) => {
      if (!binary || !(raw instanceof Buffer) || !raw.length) return socket.close(1003)
      if (!peer && !frames && raw.equals(emptyHello)) firstHello = raw
      pending += raw.length
      if (++frames > 1024 || pending > 16 * 1024 * 1024) return socket.close(1013)
      queue = queue.then(async () => {
        if (peer && !rejected) await handle(peer, raw, replayed && raw === firstHello)
      }).catch(reject).finally(() => { pending -= raw.length; frames-- })
    })
    socket.on("pong", () => { if (peer) peer.alive = true })
    // Closing a tab can finish the network handshake before the per-frame
    // permission checks complete. Drain already received frames in order.
    const drained = new Promise<void>(resolve => {
      socket.on("close", () => {
        void queue.then(() => { if (peer) leave(peer) }).finally(resolve)
      })
    })
    drains.add(drained)
    void drained.then(() => drains.delete(drained))
  })

  const reconcile = setInterval(() => {
    void store.ensureLinked().catch(failed)
    for (const [id, room] of rooms) void store.refresh(id).catch(error => {
      if (error instanceof Fault && error.status === 404) {
        for (const peer of room.peers) peer.socket.close(4403, "Board unavailable")
      } else failed(error)
    })
    store.prune()
  }, 3000)
  const heartbeat = setInterval(() => {
    for (const room of rooms.values()) for (const peer of room.peers) {
      if (peer.socket.readyState !== WebSocket.OPEN) continue
      if (!peer.alive) { peer.socket.terminate(); continue }
      peer.alive = false
      peer.socket.ping()
      void access(peer.board, peer.token).then(({role}) => {
        if (peer.principal.role !== role) peer.socket.close(4403, "Permissions changed")
      }).catch(err => peer.socket.close(err instanceof Fault && err.status === 403 ? 4403 : 1011))
    }
  }, 15000)

  let shutdown: Promise<void> | undefined
  async function stop() {
    clearInterval(heartbeat)
    clearInterval(reconcile)
    sub.disconnect()
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    ws.close()
    for (const socket of ws.clients) socket.terminate()
    // Keep PostgreSQL and the publisher alive until accepted requests,
    // including those still waiting for authorization, finish draining.
    await Promise.all([closed, ...drains])
    await store.close()
    pub.disconnect()
  }
  return { server, instance, close: () => shutdown ??= stop() }
}
