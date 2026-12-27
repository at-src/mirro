import { randomUUID } from "node:crypto"
import { Pool, type PoolClient } from "pg"
import * as Y from "yjs"
import { objects, identity, Fault, rebaseUndo, type Inverse, type ReplayPlan, type UndoResult } from "./document.js"

const schema = `
CREATE TABLE IF NOT EXISTS rt_boards (
  board_id text PRIMARY KEY,
  generation int NOT NULL DEFAULT 1,
  seq int NOT NULL DEFAULT 0,
  checkpoint int NOT NULL DEFAULT 0,
  snapshot bytea
);
CREATE TABLE IF NOT EXISTS rt_updates (
  board_id text NOT NULL REFERENCES rt_boards ON DELETE CASCADE,
  seq int NOT NULL,
  delta bytea NOT NULL,
  PRIMARY KEY(board_id, seq)
);
CREATE TABLE IF NOT EXISTS rt_versions (
  id text PRIMARY KEY,
  board_id text NOT NULL REFERENCES rt_boards ON DELETE CASCADE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  snapshot bytea NOT NULL
);
CREATE INDEX IF NOT EXISTS rt_versions_board ON rt_versions (board_id,created_at DESC);
CREATE TABLE IF NOT EXISTS rt_ai (
  board_id text NOT NULL REFERENCES rt_boards ON DELETE CASCADE,
  generation int NOT NULL,
  operation_id text NOT NULL,
  inverse jsonb NOT NULL,
  undone boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(board_id, generation, operation_id)
);
ALTER TABLE rt_ai ADD COLUMN IF NOT EXISTS base_seq int;
ALTER TABLE rt_ai ADD COLUMN IF NOT EXISTS version int NOT NULL DEFAULT 0;
ALTER TABLE rt_ai ADD COLUMN IF NOT EXISTS replay jsonb;`

type Revision = { generation: number; seq: number }
type Head = Revision & { checkpoint: number }
export type Notice = Revision & { board: string; delta?: Uint8Array; undo?: UndoResult & { operation_id: string; version:number; redo?:boolean } }
type Sink = (notice: Notice, local: boolean) => void
type Replay = (updates: readonly Uint8Array[]) => void

export function load(bytes?: Uint8Array) {
  const doc = new Y.Doc()
  objects(doc)
  if (bytes) Y.applyUpdate(doc, bytes)
  return doc
}

class Cache {
  doc = load()
  generation = 0
  seq = 0
  touched = Date.now()
  pending = 0
  queue = Promise.resolve()
  refresh?: Promise<void>
  replace(doc: Y.Doc, head: Head) {
    this.doc.destroy()
    this.doc = doc
    this.generation = head.generation
    this.seq = head.seq
  }
}

export class Transaction {
  constructor(private db: PoolClient, readonly board: string, readonly generation: number, readonly revision: number, readonly doc: Y.Doc) {}
  // Invalid browser bytes can change internal Yjs state without a visible event.
  resetOnError = false
  undo?: Notice["undo"]
  restoreBytes?: Buffer

  async saveVersion(name: string, bytes = Y.encodeStateAsUpdate(this.doc)) {
    const id = randomUUID()
    await this.db.query("INSERT INTO rt_versions(id,board_id,name,snapshot) VALUES ($1,$2,$3,$4)",
      [id, this.board, name, Buffer.from(bytes)])
    return { id }
  }

  async versions() {
    const { rows } = await this.db.query("SELECT id,name,created_at FROM rt_versions WHERE board_id=$1 ORDER BY created_at DESC", [this.board])
    return { versions: rows }
  }

  async snapshot(id: string) {
    const { rows } = await this.db.query("SELECT snapshot FROM rt_versions WHERE board_id=$1 AND id=$2", [this.board, id])
    if (!rows.length) throw new Fault(404, "Version not found")
    return rows[0].snapshot as Buffer
  }

  async restore(id: string) {
    this.restoreBytes = await this.snapshot(id)
    await this.saveVersion("Before restore")
    return { generation: this.generation + 1 }
  }

  async operations() {
    // Return only generated content IDs, never text or historical input values.
    const { rows } = await this.db.query(`
      SELECT operation_id,undone,version,replay IS NOT NULL AS can_redo,
        ARRAY(SELECT jsonb_build_object('id',e->>'id','type',e->'after'->>'type','identity',e->>'identity')
              FROM jsonb_array_elements(inverse) e WHERE e->>'before' IS NULL
              AND e->'after'->>'type' <> 'connector') AS generated
      FROM rt_ai WHERE board_id=$1 AND generation=$2
      ORDER BY base_seq DESC NULLS LAST,created_at DESC,operation_id DESC`,
      [this.board, this.generation])
    const entries=objects(this.doc)
    type Ref = {id:string; type:string; identity:string}
    return {operations:rows.map(({generated,...row})=>{
      const refs:Ref[]=generated
      const content=refs.some(o=>o.type==="text") ? refs.filter(o=>o.type==="text") : refs
      const visible=content.filter(o=>{
        const item=entries.get(o.id)
        return item && (!o.identity || identity(item)===o.identity)
      })
      return {...row,content_ids:content.map(o=>o.id),object_ids:visible.map(o=>o.id)}
    })}
  }

  async operation(id: string) {
    const { rows } = await this.db.query(
      "SELECT inverse,undone,version,replay FROM rt_ai WHERE board_id=$1 AND generation=$2 AND operation_id=$3",
      [this.board, this.generation, id])
    return rows[0] as { inverse: Inverse[]; undone: boolean; version:number; replay:ReplayPlan|null } | undefined
  }

  async record(id: string, inverse: Inverse[]) {
    await this.db.query("INSERT INTO rt_ai(board_id,generation,operation_id,inverse,base_seq) VALUES ($1,$2,$3,$4,$5)",
      [this.board, this.generation, id, JSON.stringify(inverse), this.revision])
  }

  async rebaseLater(id: string, inverse: Inverse[]) {
    if (!inverse.some(op => op.before)) return
    // The board row lock serializes application and reversal across replicas.
    // Legacy operations without base_seq retain their timestamp ordering.
    const { rows } = await this.db.query<{operation_id:string, inverse:Inverse[]}>(`
      SELECT later.operation_id,later.inverse FROM rt_ai later
      JOIN rt_ai target USING(board_id,generation)
      WHERE later.board_id=$1 AND later.generation=$2 AND target.operation_id=$3 AND NOT later.undone
        AND (COALESCE(later.base_seq,-1),later.created_at,later.operation_id)
          > (COALESCE(target.base_seq,-1),target.created_at,target.operation_id)
      ORDER BY later.base_seq NULLS FIRST,later.created_at,later.operation_id`, [this.board,this.generation,id])
    for (const op of rows) {
      if (!rebaseUndo(inverse,op.inverse)) continue
      await this.db.query("UPDATE rt_ai SET inverse=$4 WHERE board_id=$1 AND generation=$2 AND operation_id=$3",
        [this.board,this.generation,op.operation_id,JSON.stringify(op.inverse)])
    }
  }

  async markUndone(id: string, plan: ReplayPlan|null) {
    await this.db.query(`UPDATE rt_ai SET undone=true, version=version+1, replay=$4
      WHERE board_id=$1 AND generation=$2 AND operation_id=$3`,
      [this.board, this.generation, id,plan])
  }

  async markRedone(id:string, inverse:Inverse[]) {
    // Recreated Y.Maps have fresh identities. Keep the original AI values for
    // survivors so a later undo never mistakes a human edit for AI output.
    await this.db.query(`UPDATE rt_ai SET undone=false, version=version+1, replay=NULL, inverse=$4, base_seq=$5
      WHERE board_id=$1 AND generation=$2 AND operation_id=$3`,
      [this.board,this.generation,id,JSON.stringify(inverse),this.revision])
  }
}

export class Store {
  private caches = new Map<string, Cache>()
  private linked = false
  private linking?: Promise<void>
  private closed = false
  constructor(private pool: Pool, private notify: Sink, private compactEvery = 128) {}
  async init() { await this.configure(true) }

  // The browser needs a generation to choose its IndexedDB namespace.
  // A socket may land on another replica, so avoid replaying the whole
  // document here. The socket checks again under the board lock at join.
  async generation(board: string): Promise<number> {
    if (this.closed) throw new Fault(503, "Realtime service shutting down")
    const {rows} = await this.pool.query<{generation:number}>(
      "SELECT generation FROM rt_boards WHERE board_id=$1", [board])
    return rows[0]?.generation ?? 1
  }

  // PostgreSQL gives this single statement one consistent view across
  // compaction and restore. Keep large histories on the socket-only path.
  async bootstrap(board: string) {
    const { rows } = await this.pool.query<{
      generation: number, seq: number, checkpoint: number, snapshot: Buffer | null, tail: Buffer[] | null
    }>(`
      SELECT generation,seq,checkpoint,
        CASE WHEN octet_length(snapshot) <= 1048576 THEN snapshot END AS snapshot,
        CASE WHEN octet_length(snapshot) <= 1048576 THEN (
          SELECT array_agg(delta ORDER BY seq) FROM rt_updates WHERE board_id=$1
          HAVING sum(octet_length(delta)) <= 524288
        ) END AS tail
      FROM rt_boards WHERE board_id=$1`, [board])
    const head = rows[0]
    if (!head) return {generation:1}
    const tail = head.tail ?? []
    if (!head.snapshot || tail.length !== head.seq-head.checkpoint) return {generation:head.generation}
    return {generation:head.generation, updates:[head.snapshot,...tail].map(b => b.toString("base64"))}
  }

  // Startup order is arbitrary. Attach the FK as soon as FastAPI's table
  // exists. NOT VALID enforces new rows without deleting legacy orphan data.
  private async configure(initial: boolean) {
    // Both replicas can boot on an empty database at the same time.
    const db = await this.pool.connect()
    try {
      await db.query("BEGIN")
      await db.query("SELECT pg_advisory_xact_lock(56007125)")
      if (initial) await db.query(schema)
      const { rows: [state] } = await db.query(`
        SELECT to_regclass('boards') IS NOT NULL AS ready,
          EXISTS(SELECT FROM pg_constraint
            WHERE conrelid='rt_boards'::regclass AND conname='rt_board_owner') AS installed`)
      if (state.ready && !state.installed) {
        await db.query(`ALTER TABLE rt_boards ADD CONSTRAINT rt_board_owner
          FOREIGN KEY(board_id) REFERENCES boards(id) ON DELETE CASCADE NOT VALID`)
      }
      await db.query("COMMIT")
      this.linked = state.ready
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {})
      throw error
    } finally { db.release() }
  }

  ensureLinked() {
    if (this.linked || this.closed) return Promise.resolve()
    return this.linking ??= this.configure(false).finally(() => { this.linking = undefined })
  }

  prune() {
    for (const [id, cache] of this.caches) {
      if (cache.pending === 0 && Date.now() - cache.touched > 90_000) {
        this.caches.delete(id)
        cache.doc.destroy()
      }
    }
  }

  async close() {
    this.closed = true
    await this.linking?.catch(() => {})
    await Promise.all([...this.caches.values()].map(c => c.queue))
    for (const c of this.caches.values()) c.doc.destroy()
    await this.pool.end()
  }

  // Per-process queue keeps a single mutable Y.Doc private until COMMIT.
  // Across replicas the board row lock linearizes API reads, persistence,
  // compaction and restoration. Yjs still merges concurrent offline changes.
  run<T>(board: string, fn: (tx: Transaction) => T | Promise<T>, expected?: number, replay?: Replay): Promise<T> {
    if (this.closed) return Promise.reject(new Fault(503, "Realtime service shutting down"))
    let cache = this.caches.get(board)
    if (!cache) {
      cache = new Cache()
      this.caches.set(board, cache)
    }
    cache.pending++
    const result = cache.queue.then(() => this.execute(board, cache, fn, expected, replay))
    cache.queue = result.then(() => {}, () => {}).finally(() => {
      cache.pending--
      cache.touched = Date.now()
    })
    return result
  }

  async refresh(board: string, hint?: Revision) {
    const cached = this.caches.get(board)
    if (!cached) return this.run(board, () => {})
    // One round trip can satisfy hundreds of Pub/Sub notices. Re-check a
    // concurrent notice after completion in case it arrived after SELECT.
    while (!this.closed) {
      if (hint && (cached.generation > hint.generation ||
          (cached.generation === hint.generation && cached.seq >= hint.seq))) return
      if (!cached.refresh) {
        cached.refresh = this.run(board, () => {}).finally(() => { cached.refresh = undefined })
        return cached.refresh
      }
      await cached.refresh
      if (!hint) return
    }
  }

  private async catchUp(db: PoolClient, board: string, cache: Cache, head: Head, replay?: Replay) {
    const reset = cache.generation !== head.generation
    const reload = reset || cache.seq < head.checkpoint
    const from = reload ? head.checkpoint : cache.seq
    const updates: Uint8Array[] = []
    if (reload) {
      const result = await db.query("SELECT snapshot FROM rt_boards WHERE board_id=$1", [board])
      const bytes = result.rows[0].snapshot as Buffer | null
      if (bytes) updates.push(bytes)
    }
    if (from < head.seq) {
      const { rows } = await db.query("SELECT delta FROM rt_updates WHERE board_id=$1 AND seq>$2 ORDER BY seq", [board, from])
      if (rows.length !== head.seq-from) throw new Error("Non-contiguous board update log")
      for (const { delta } of rows) updates.push(delta)
    }
    // The row lock protects this complete, committed prefix. Let a fresh
    // browser decode it in parallel with a cold replica rebuilding its doc.
    if (reload && updates.length) replay?.(updates)
    if (reload) cache.replace(load(), { ...head, seq: from })
    for (const update of updates) Y.applyUpdate(cache.doc, update)
    cache.seq = head.seq
    if (updates.length || reset) {
      this.notify({ board, generation: head.generation, seq: cache.seq,
        // Cold join has no listeners yet. Merge only for an existing room.
        get delta() { return updates.length > 1 ? Y.mergeUpdates(updates) : updates[0] } }, false)
    }
  }

  private async execute<T>(board: string, cache: Cache, fn: (tx: Transaction) => T | Promise<T>, expected?: number, replay?: Replay): Promise<T> {
    const db = await this.pool.connect()
    // First access may create rt_boards in this transaction. A validation
    // failure rolls that row back even if Yjs did not emit an update.
    let mutated = !cache.generation
    try {
      await db.query("BEGIN")
      if (!cache.generation) await db.query("INSERT INTO rt_boards(board_id) VALUES ($1) ON CONFLICT DO NOTHING", [board])
      const { rows } = await db.query<Head>("SELECT generation,seq,checkpoint FROM rt_boards WHERE board_id=$1 FOR UPDATE", [board])
      const head = rows[0]
      if (!head) throw new Fault(404, "Board no longer exists")
      try { await this.catchUp(db, board, cache, head, expected === head.generation ? replay : undefined) }
      catch (err) { mutated = true; throw err }
      if (expected !== undefined && expected !== head.generation) throw new Fault(409, "Stale board generation")

      const tx = new Transaction(db, board, head.generation, head.seq, cache.doc)
      const changes: Uint8Array[] = []
      const capture = (update: Uint8Array) => { mutated = true; changes.push(update) }
      cache.doc.on("update", capture)
      let result: T
      try { result = await fn(tx) }
      catch (err) { if (tx.resetOnError) mutated = true; throw err }
      finally { cache.doc.off("update", capture) }

      let notice: Notice | undefined
      if (tx.restoreBytes) {
        await db.query("DELETE FROM rt_updates WHERE board_id=$1", [board])
        await db.query("UPDATE rt_boards SET generation=generation+1,seq=0,checkpoint=0,snapshot=$2 WHERE board_id=$1",
          [board, tx.restoreBytes])
        notice = { board, generation: head.generation + 1, seq: 0 }
      } else if (changes.length) {
        const delta = changes.length === 1 ? changes[0] : Y.mergeUpdates(changes)
        const seq = head.seq + 1
        if (seq - head.checkpoint >= this.compactEvery) {
          const snapshot = Buffer.from(Y.encodeStateAsUpdate(cache.doc))
          await tx.saveVersion("Automatic checkpoint", snapshot)
          await db.query("UPDATE rt_boards SET seq=$2,checkpoint=$2,snapshot=$3 WHERE board_id=$1", [board, seq, snapshot])
          await db.query("DELETE FROM rt_updates WHERE board_id=$1 AND seq<=$2", [board, seq])
        } else {
          await db.query(`WITH inserted AS (
              INSERT INTO rt_updates(board_id,seq,delta) VALUES ($1,$2,$3)
            ) UPDATE rt_boards SET seq=$2 WHERE board_id=$1`, [board, seq, Buffer.from(delta)])
          if (seq === 1) await tx.saveVersion("First edit")
        }
        notice = { board, generation: head.generation, seq, delta }
      }
      await db.query("COMMIT")
      if (notice) {
        if (tx.restoreBytes) cache.replace(load(tx.restoreBytes), { ...head, ...notice })
        cache.seq = notice.seq
        this.notify({...notice, undo:tx.undo}, true)
      } else if (tx.undo) {
        // All generated shapes may have been edited. No Yjs delta is needed.
        this.notify({board, generation:head.generation, seq:head.seq, undo:tx.undo},true)
      }
      return result
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {})
      // Never let a speculative in-memory mutation outlive a failed transaction.
      if (mutated) cache.replace(load(), { generation: 0, seq: 0, checkpoint: 0 })
      if (err instanceof Error && "code" in err && err.code === "23503") throw new Fault(404, "Board no longer exists")
      throw err
    } finally { db.release() }
  }
}
