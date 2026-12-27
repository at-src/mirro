import type { IncomingMessage, ServerResponse } from "node:http"
import { createHash, timingSafeEqual } from "node:crypto"
import { z } from "zod"
import { type Store, load, type Transaction } from "./store.js"
import { applyEdit, createObject, Fault, identifier, objects, parseEdit, patchObject, readAll, redoEdit, undoWithReplay } from "./document.js"

async function dispatch(tx: Transaction, method: string, resource: string, id: string | undefined, action: string | undefined, body: unknown) {
  const doc = tx.doc
  if (action) {
    if (resource === "versions" && method === "POST" && action === "restore" && id) return tx.restore(id)
  } else if (resource === "objects") {
    if (method === "GET" && !id) return { objects: readAll(doc), generation: tx.generation, revision: tx.revision }
    if (method === "GET" && id) {
      const item = objects(doc).get(id)
      if (!item) throw new Fault(404, "Object not found")
      return item.toJSON()
    }
    if (method === "POST" && !id) return doc.transact(() => createObject(doc, body))
    if (method === "PATCH" && id) return doc.transact(() => patchObject(doc, id, body))
  } else if (resource === "versions") {
    if (method === "GET" && !id) return tx.versions()
    if (method === "GET" && id) {
      const old = load(await tx.snapshot(id))
      try { return { objects: readAll(old) } }
      finally { old.destroy() }
    }
    if (method === "POST" && !id) return tx.saveVersion(z.object({name:z.string().trim().min(1).max(150)}).parse(body).name)
  } else if (resource === "ai") {
    if (method === "GET" && !id) return tx.operations()
    if (method === "POST" && !id) {
      const edit = parseEdit(body)
      if (edit.generation !== tx.generation) throw new Fault(409, "Board restored during generation")
      if (!await tx.operation(edit.job_id)) {
        if (edit.expected_revision !== undefined && edit.expected_revision !== tx.revision)
          throw new Fault(409, "Board changed while generating. Try again.")
        const inverse = doc.transact(() => applyEdit(doc, edit))
        await tx.record(edit.job_id, inverse)
      }
      return { operation_id: edit.job_id }
    }
    if (method === "POST" && (id === "undo" || id === "redo")) {
      const { operation_id, version } = z.object({
        operation_id: identifier, version:z.number().int().nonnegative().optional()
      }).parse(body)
      const op = await tx.operation(operation_id)
      if (!op) throw new Fault(404, "AI operation not found")
      if (op.undone === (id==="undo")) return {ok:true}
      if (version!==undefined && version!==op.version)
        throw new Fault(409,"This shared edit changed. Refresh the history and try again.")
      const receipt={operation_id,version:op.version+1}
      if (id==="undo") {
        const updates=op.inverse.filter(o=>o.before)
        const affected=updates.map(o=>Object.keys(o.after).length)
        await tx.rebaseLater(operation_id,op.inverse)
        const superseded=updates.some((o,i)=>affected[i]!==Object.keys(o.after).length)
        const {result,plan}=doc.transact(()=>undoWithReplay(doc,op.inverse))
        tx.undo = {...receipt,...result}
        // No safe forward edit exists if the content was already deleted,
        // or a later cluster took ownership of the original layout.
        const available=new Set([...plan.removed,...plan.survivors])
        const canReplay=!superseded && op.inverse.some(o=>available.has(o.id) &&
          (result.kind==="summary" ? o.after.type==="text" : o.after.type!=="connector"))
        await tx.markUndone(operation_id,canReplay ? plan : null)
      } else {
        const plan=op.replay
        if (!plan) throw new Fault(409,"No safe redo is available for this edit.")
        tx.undo = {...receipt,redo:true,...doc.transact(()=>redoEdit(doc,op.inverse,plan))}
        await tx.markRedone(operation_id,op.inverse)
      }
      return { ok: true, undo:tx.undo }
    }
  }
  throw new Fault(404, "Unknown route")
}

async function readBody(req: IncomingMessage) {
  if (req.method === "GET") return {}
  let length = 0
  const chunks = []
  for await (const part of req) {
    length += part.length
    if (length > 4 * 1024 * 1024) throw new Fault(413, "Body too large")
    chunks.push(part)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString() || "{}") }
  catch { throw new Fault(400, "Invalid JSON") }
}

function digest(value: string) { return createHash("sha256").update(value).digest() }

export function router(store: Store, secret: string, instance: string) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Content-Type", "application/json")
    try {
      const path = new URL(req.url ?? "/", "http://localhost").pathname
      if (path === "/health") return res.end(JSON.stringify({ok:true,instance}))
      const auth = req.headers["x-internal-secret"]
      if (typeof auth !== "string" || !timingSafeEqual(digest(auth), digest(secret))) throw new Fault(403, "Internal only")
      const matched = /^\/internal\/boards\/([\w-]{1,128})\/(\w+)(?:\/([\w-]{1,128}))?(?:\/(\w+))?$/.exec(path)
      if (!matched) throw new Fault(404, "Unknown route")
      const [, board, resource, id, action] = matched
      if (resource === "bootstrap" && req.method === "GET" && !id) {
        return res.end(JSON.stringify(await store.bootstrap(board)))
      }
      if (resource === "state" && req.method === "GET" && !id) {
        return res.end(JSON.stringify({generation: await store.generation(board)}))
      }
      const body = await readBody(req)
      const result = await store.run(board, tx => dispatch(tx, req.method!, resource, id, action, body))
      res.end(JSON.stringify(result))
    } catch (err) {
      const known = err instanceof Fault || err instanceof z.ZodError
      if (!known) console.error("Internal request failed", err)
      res.statusCode = err instanceof Fault ? err.status : known ? 422 : 500
      res.end(JSON.stringify({detail: err instanceof Fault ? err.message : known ? "Invalid input" : "Realtime service failed"}))
    }
  }
}
