import { randomUUID } from "node:crypto"
import { Pool, type PoolClient } from "pg"
import * as Y from "yjs"
import { objects, Fault, type Inverse } from "./document.js"

// The lock also serializes DDL when two replicas start simultaneously.
const schema = `
BEGIN;
SELECT pg_advisory_xact_lock(896758493);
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
COMMIT;`

type Head = { generation: number; seq: number; checkpoint: number }
export type Notice = { board: string; generation: number; seq: number; delta?: Uint8Array }
type Sink = (notice: Notice, local: boolean) => void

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
  replace(doc: Y.Doc, head: Head) {
    this.doc.destroy()
    this.doc = doc
    this.generation = head.generation
    this.seq = head.seq
  }
}

export class Transaction {
  constructor(private db: PoolClient, readonly board: string, readonly generation: number, readonly doc: Y.Doc) {}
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
    const { rows } = await this.db.query(
      "SELECT operation_id,undone FROM rt_ai WHERE board_id=$1 AND generation=$2 ORDER BY created_at DESC",
      [this.board, this.generation])
    return { operations: rows }
  }

  async operation(id: string) {
    const { rows } = await this.db.query(
      "SELECT inverse,undone FROM rt_ai WHERE board_id=$1 AND generation=$2 AND operation_id=$3",
      [this.board, this.generation, id])
    return rows[0] as { inverse: Inverse[]; undone: boolean } | undefined
  }

  async record(id: string, inverse: Inverse[]) {
    await this.db.query("INSERT INTO rt_ai(board_id,generation,operation_id,inverse) VALUES ($1,$2,$3,$4)",
      [this.board, this.generation, id, JSON.stringify(inverse)])
  }

  async markUndone(id: string) {
    await this.db.query("UPDATE rt_ai SET undone=true WHERE board_id=$1 AND generation=$2 AND operation_id=$3",
      [this.board, this.generation, id])
  }
}

export class Store {
  private caches = new Map<string, Cache>()
  constructor(private pool: Pool, private notify: Sink, private compactEvery = 128) {}
  async init() {
    // Both replicas can boot on an empty database at the same time.
    const db = await this.pool.connect()
    try {
      await db.query("BEGIN")
      await db.query("SELECT pg_advisory_xact_lock(56007125)")
      await db.query(schema)
      await db.query("COMMIT")
    } catch (error) {
      await db.query("ROLLBACK")
      throw error
    } finally { db.release() }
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
    await Promise.all([...this.caches.values()].map(c => c.queue))
    for (const c of this.caches.values()) c.doc.destroy()
    await this.pool.end()
  }

  // Per-process queue keeps a single mutable Y.Doc private until COMMIT.
  // Across replicas the board row lock linearizes API reads, persistence,
  // compaction and restoration. Yjs still merges concurrent offline changes.
  run<T>(board: string, fn: (tx: Transaction) => T | Promise<T>, expected?: number): Promise<T> {
    let cache = this.caches.get(board)
    if (!cache) {
      cache = new Cache()
      this.caches.set(board, cache)
    }
    cache.pending++
    const result = cache.queue.then(() => this.execute(board, cache, fn, expected))
    cache.queue = result.then(() => {}, () => {}).finally(() => {
      cache.pending--
      cache.touched = Date.now()
    })
    return result
  }

  async refresh(board: string, hint?: Head) {
    const cached = this.caches.get(board)
    if (hint && cached && cached.generation === hint.generation && cached.seq >= hint.seq) return
    await this.run(board, () => {})
  }

  private async catchUp(db: PoolClient, board: string, cache: Cache, head: Head) {
    const reset = cache.generation !== head.generation
    const updates: Uint8Array[] = []
    if (reset || cache.seq < head.checkpoint) {
      const result = await db.query("SELECT snapshot FROM rt_boards WHERE board_id=$1", [board])
      const bytes = result.rows[0].snapshot as Buffer | null
      cache.replace(load(bytes ?? undefined), { ...head, seq: head.checkpoint })
      if (bytes) updates.push(bytes)
    }
    if (cache.seq < head.seq) {
      const { rows } = await db.query("SELECT delta FROM rt_updates WHERE board_id=$1 AND seq>$2 ORDER BY seq", [board, cache.seq])
      for (const { delta } of rows) {
        Y.applyUpdate(cache.doc, delta)
        updates.push(delta)
      }
      cache.seq = head.seq
    }
    if (updates.length || reset) {
      this.notify({ board, generation: head.generation, seq: cache.seq,
        delta: updates.length === 1 ? updates[0] : updates.length ? Y.mergeUpdates(updates) : undefined }, false)
    }
  }

  private async execute<T>(board: string, cache: Cache, fn: (tx: Transaction) => T | Promise<T>, expected?: number): Promise<T> {
    const db = await this.pool.connect()
    let mutated = false
    try {
      await db.query("BEGIN")
      if (!cache.generation) await db.query("INSERT INTO rt_boards(board_id) VALUES ($1) ON CONFLICT DO NOTHING", [board])
      const { rows } = await db.query<Head>("SELECT generation,seq,checkpoint FROM rt_boards WHERE board_id=$1 FOR UPDATE", [board])
      const head = rows[0]
      try { await this.catchUp(db, board, cache, head) }
      catch (err) { mutated = true; throw err }
      if (expected !== undefined && expected !== head.generation) throw new Fault(409, "Stale board generation")

      const tx = new Transaction(db, board, head.generation, cache.doc)
      const changes: Uint8Array[] = []
      const capture = (update: Uint8Array) => { mutated = true; changes.push(update) }
      cache.doc.on("update", capture)
      let result: T
      try { result = await fn(tx) }
      catch (err) { mutated = true; throw err }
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
          await db.query("INSERT INTO rt_updates(board_id,seq,delta) VALUES ($1,$2,$3)", [board, seq, Buffer.from(delta)])
          await db.query("UPDATE rt_boards SET seq=$2 WHERE board_id=$1", [board, seq])
          if (seq === 1) await tx.saveVersion("First edit")
        }
        notice = { board, generation: head.generation, seq, delta }
      }
      await db.query("COMMIT")
      if (notice) {
        if (tx.restoreBytes) cache.replace(load(tx.restoreBytes), { ...head, ...notice })
        cache.seq = notice.seq
        this.notify(notice, true)
      }
      return result
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {})
      // Never let a speculative in-memory mutation outlive a failed transaction.
      if (mutated) cache.replace(load(), { generation: 0, seq: 0, checkpoint: 0 })
      throw err
    } finally { db.release() }
  }
}
