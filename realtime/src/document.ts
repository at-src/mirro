import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import * as Y from "yjs"
import { z } from "zod"

export class Fault extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const coordinate = z.number().finite().min(-1e9).max(1e9)
// A lone surrogate changes on Yjs' UTF-8 wire. PostgreSQL JSONB (AI
// inverses) also cannot represent NUL. Reject both before mutation.
const plain = (limit: number) => z.string().max(limit).refine(value =>
  !/[\u0000\uD800-\uDFFF]/u.test(value), "Invalid Unicode")
const shape = z.object({
  id: identifier.optional(),
  type: z.enum(["sticky", "rect", "ellipse", "text", "connector", "frame"]),
  x: coordinate, y: coordinate, w: coordinate, h: coordinate,
  text: plain(100_000).default(""),
  color: plain(64).optional(),
  fontSize: z.number().positive().max(512).optional(),
  autoWidth: z.boolean().optional(),
  stackOrder: z.number().finite().optional(),
  frameId: identifier.nullable().optional(),
  from: identifier.nullable().optional(),
  to: identifier.nullable().optional(),
  fromAngle: z.number().min(-Math.PI).max(Math.PI).optional(),
  toAngle: z.number().min(-Math.PI).max(Math.PI).optional(),
}).strict()

const changes = shape.partial()
const fields = shape.extend({ id: identifier })
const aiEdit = z.object({
  job_id: identifier, generation: z.number().int().positive(),
  expected_revision: z.number().int().nonnegative().optional(),
  create: z.array(shape).max(500).default([]),
  update: z.array(changes.extend({ id: identifier })).max(2000).default([]),
})
type Entry = Record<string, unknown>
export type Edit = z.infer<typeof aiEdit>
export type Inverse = { id: string, identity?: string, before: Entry | null, after: Entry }
export const parseEdit = (data: unknown) => aiEdit.parse(data)

export function objects(doc: Y.Doc) {
  return doc.getMap<Y.Map<unknown>>("objects")
}

export function readAll(doc: Y.Doc) {
  return Array.from(objects(doc).values(), (obj) => obj.toJSON())
}

// Preserve the original Yjs IDs of the unchanged prefix and suffix. A full
// delete/reinsert would duplicate both sides of an independent offline edit.
function replaceText(text: Y.Text, value: string) {
  const old = text.toString()
  if (value === old) return
  let start = 0
  let end = 0
  while (start < old.length && old[start] === value[start]) start++
  // Y.Text indexes UTF-16. Never retain half of a surrogate pair.
  if (start && /[\uD800-\uDBFF]/.test(old[start-1])) start--
  while (end < Math.min(old.length, value.length) - start &&
    old[old.length-1-end] === value[value.length-1-end]) end++
  if (end && /[\uDC00-\uDFFF]/.test(old[old.length-end])) end--
  if (old.length > start + end) text.delete(start, old.length - start - end)
  if (value.length > start + end) text.insert(start, value.slice(start, value.length - end))
}

function setFields(map: Y.Map<unknown>, data: Entry) {
  for (const [key, value] of Object.entries(data)) {
    if (key === "id" || key === "__proto__" || key === "constructor" || key === "prototype") continue
    if (value === undefined) {
      map.delete(key)
    } else if (key === "text") {
      const content = map.get("text")
      if (content instanceof Y.Text) replaceText(content, String(value))
      else map.set("text", new Y.Text(String(value)))
    } else if (!isDeepStrictEqual(map.get(key), value)) map.set(key, value)
  }
}

// All server edits are applied inside a Yjs transaction owned by the store.
export function createObject(doc: Y.Doc, input: unknown) {
  const data = shape.parse(input)
  const id = data.id ?? randomUUID()
  const entries = objects(doc)
  if (entries.has(id)) throw new Fault(409, "Object already exists")
  const item = new Y.Map<unknown>()
  entries.set(id, item)
  item.set("id", id)
  setFields(item, data)
  return { id }
}

function find(doc: Y.Doc, id: string) {
  const item = objects(doc).get(id)
  if (!item) throw new Fault(404, "Object no longer exists")
  return item
}

export function patchObject(doc: Y.Doc, id: string, input: unknown) {
  const data = changes.parse(input)
  const item = find(doc, id)
  if (data.id && data.id !== id) throw new Fault(422, "Cannot change id")
  if (data.type && data.type !== item.get("type")) throw new Fault(422, "Cannot change type")
  if (item.get("type") === "text" && data.w !== undefined && data.autoWidth === undefined)
    data.autoWidth = false
  setFields(item, data)
  return { id }
}

// A user may delete and recreate a shape with the same external ID. The
// nested map's Yjs ID survives snapshots but changes on replacement.
export function identity(item: Y.Map<unknown>) {
  const id = Y.createRelativePositionFromTypeIndex(item, 0).type!
  return id.client + ":" + id.clock
}

export function applyEdit(doc: Y.Doc, edit: Edit): Inverse[] {
  const inverse: Inverse[] = []
  for (const data of edit.update) {
    const { id, ...patch } = data
    const item = find(doc, id)
    const before = item.toJSON()
    patchObject(doc, id, patch)
    inverse.push({ id, identity: identity(item), before, after: patch })
  }
  for (const data of edit.create) {
    const { id } = createObject(doc, data)
    const item = find(doc, id)
    inverse.push({ id, identity: identity(item), before: null, after: item.toJSON() })
  }
  return inverse
}

// If B moved a note after A, undoing A must leave B's layout intact.
// Transfer A's original values to B's undo record, except where B
// observed a human edit between the jobs. Each key transfers only once.
export function rebaseUndo(earlier: Inverse[], later: Inverse[]) {
  const targets = new Map(earlier.filter(op => op.before).map(op => [op.id,op]))
  let changed = false
  for (const op of later) {
    const target = targets.get(op.id)
    if (!op.before || !target?.before || target.identity !== op.identity) continue
    for (const key of Object.keys(op.after)) {
      if (!Object.hasOwn(target.after,key)) continue
      if (isDeepStrictEqual(op.before[key],target.after[key])) {
        if (Object.hasOwn(target.before,key)) op.before[key] = target.before[key]
        else delete op.before[key]
        changed = true
      }
      delete target.after[key]
    }
  }
  return changed
}

export type UndoResult = {
  kind: "diagram" | "cluster" | "summary" | "edit"
  edited: string[]
  linked: string[]
}

// Forward values for generated objects are already in the inverse. Only
// record what undo actually removed or changed, never a board snapshot.
type Repair = {id:string; identity:string; expected:Entry; restore:Entry}
export type ReplayPlan = {removed:string[]; survivors:string[]; repairs:Repair[]}

export function operationKind(inverse:Inverse[]): UndoResult["kind"] {
  return inverse.some(op=>op.before) ? "cluster"
    : inverse.some(op=>op.after.type==="connector") ? "diagram"
    : inverse.some(op=>op.after.type==="text") ? "summary" : "edit"
}

export function undoEdit(doc: Y.Doc, inverse: Inverse[]): UndoResult {
  // An AI-created shape is removed only when unmodified. For existing shapes
  // compare fields independently so a later human edit survives a shared undo.
  const remove = new Set<string>()
  const edited = new Set<string>()
  const linked = new Set<string>()
  const entries = objects(doc)
  // These are the three edit shapes produced by api/plans.py, including
  // jobs recorded before undo notifications existed.
  const kind = operationKind(inverse)
  for (const { id, identity: original, before, after } of [...inverse].reverse()) {
    const item = entries.get(id)
    if (!item || (original && identity(item) !== original)) continue
    const current = item.toJSON()
    if (before === null) {
      if (isDeepStrictEqual(current, after)) remove.add(id)
      else edited.add(id)
      continue
    }
    // A later cluster can own the layout fields removed by rebaseUndo.
    // Compare the remaining layout and any independent edits (e.g. text).
    const expected = {...before, ...after}
    for (const key of ["x","y","frameId"]) {
      if (!Object.hasOwn(after,key)) {
        delete expected[key]
        delete current[key]
      }
    }
    if (!isDeepStrictEqual(current, expected)) edited.add(id)
    for (const key of Object.keys(after)) {
      if (!isDeepStrictEqual(current[key], after[key])) continue
      let value = before[key]
      if (key === "frameId" && typeof value === "string" && objects(doc).get(value)?.get("type") !== "frame")
        value = undefined
      setFields(item, { [key]: value })
    }
  }
  // Preserve endpoints referenced by a later human connector. A retained
  // summary stays editable as loose text when its AI frame is removed.
  entries.forEach((item, id) => {
    if (remove.has(id) || item.get("type") !== "connector") return
    for (const key of ["from","to"]) {
      const target = item.get(key)
      if (typeof target === "string" && remove.delete(target)) linked.add(target)
    }
  })
  for (const id of remove) entries.delete(id)
  entries.forEach((item,id) => {
    const frame = item.get("frameId")
    if (typeof frame === "string" && (remove.has(frame) ||
        (edited.has(id) && entries.get(frame)?.get("type") !== "frame"))) item.delete("frameId")
    if (edited.has(id) && item.get("type")==="connector") {
      for (const key of ["from","to"]) {
        const target = item.get(key)
        if (typeof target === "string" && !entries.has(target)) {
          item.delete(key)
          item.delete(key+"Angle")
        }
      }
    }
  })
  return { kind, edited:[...edited], linked:[...linked] }
}

// Called under the board lock, after later AI operations have been rebased.
export function undoWithReplay(doc:Y.Doc, inverse:Inverse[]) {
  const entries=objects(doc)
  const created=new Set<string>()
  const guards=new Map<string,Entry>()
  for (const op of inverse) {
    const item=entries.get(op.id)
    if (!item || (op.identity && identity(item)!==op.identity)) continue
    if (!op.before) created.add(op.id)
    else {
      const current=item.toJSON()
      guards.set(op.id, Object.fromEntries(Object.keys(op.after).map(k=>[k,current[k]])))
    }
  }
  // Undo may detach an edited summary or a new human child from an AI frame.
  entries.forEach((item,id)=>{
    const frame=item.get("frameId")
    if (typeof frame==="string" && created.has(frame) && !guards.has(id))
      guards.set(id,{frameId:frame})
  })
  const result=undoEdit(doc,inverse)
  const plan:ReplayPlan={removed:[],survivors:[],repairs:[]}
  for (const id of created) (entries.has(id) ? plan.survivors : plan.removed).push(id)
  for (const [id,values] of guards) {
    const item=entries.get(id)
    if (!item) continue
    const now=item.toJSON()
    const expected:Entry={}, restore:Entry={}
    for (const [key,value] of Object.entries(values)) {
      if (value===undefined || isDeepStrictEqual(now[key],value)) continue
      expected[key]=now[key]
      restore[key]=value
    }
    if (Object.keys(restore).length) plan.repairs.push({id,identity:identity(item),expected,restore})
  }
  return {result,plan}
}

export function redoEdit(doc:Y.Doc, inverse:Inverse[], plan:ReplayPlan):UndoResult {
  const entries=objects(doc)
  const removed=new Set(plan.removed)
  const survivors=new Set(plan.survivors)
  const conflict=()=>new Fault(409,"The board changed after undo. Redo would overwrite newer work.")
  const recreate=inverse.filter(op=>!op.before && removed.has(op.id))
  // Validate the entire replay before creating anything. Identical external
  // IDs are not sufficient when an object was deleted and recreated.
  for (const op of inverse) {
    if (!survivors.has(op.id)) continue
    const item=entries.get(op.id)
    if (!item || op.identity!==identity(item)) throw conflict()
  }
  for (const op of recreate) {
    if (entries.has(op.id)) throw conflict()
    for (const key of ["from","to","frameId"]) {
      const ref=op.after[key]
      if (typeof ref==="string" && !removed.has(ref) && !survivors.has(ref)) throw conflict()
    }
  }
  for (const repair of plan.repairs) {
    const item=entries.get(repair.id)
    if (!item || identity(item)!==repair.identity) throw conflict()
    const current=item.toJSON()
    // JSON omits undefined. The restore keys also guard absent fields.
    for (const key of Object.keys(repair.restore)) {
      if (!isDeepStrictEqual(current[key],repair.expected[key])) throw conflict()
    }
    const frame=repair.restore.frameId
    if (typeof frame==="string" && !removed.has(frame) && entries.get(frame)?.get("type")!=="frame") throw conflict()
  }
  for (const op of recreate) {
    createObject(doc,op.after)
    op.identity=identity(entries.get(op.id)!)
  }
  for (const repair of plan.repairs) setFields(entries.get(repair.id)!,repair.restore)
  return {kind:operationKind(inverse),edited:[],linked:[]}
}

export function applyBrowserUpdate(doc: Y.Doc, update: Uint8Array) {
  const entries = objects(doc)
  const touched = new Set<string>()
  let changedType = false
  const collect = (events: Y.YEvent<any>[]) => {
    for (const event of events) {
      if (event.path.length === 1 && event instanceof Y.YMapEvent && event.keysChanged.has("type")) {
        const change = event.changes.keys.get("type")
        if (change?.action === "update" && change.oldValue !== event.target.get("type")) changedType = true
      }
      if (event.path.length) touched.add(String(event.path[0]))
      else if (event instanceof Y.YMapEvent) {
        for (const key of event.keysChanged) touched.add(key)
      }
    }
  }
  entries.observeDeep(collect)
  try {
    Y.applyUpdate(doc, update)
  } catch {
    throw new Fault(422, "Invalid CRDT update")
  } finally {
    entries.unobserveDeep(collect)
  }
  if (changedType) throw new Fault(422, "Cannot change type")
  // Map-shaped roots must not hide sequence data from a mismatched Y.Array.
  if (doc.share.size !== 1 || entries._length !== 0) throw new Fault(422, "Unexpected document root")
  // An out-of-order frame can leave missing dependencies in Yjs memory
  // without producing a persistable delta. Roll back and request a fresh diff.
  if (doc.store.pendingStructs || doc.store.pendingDs) throw new Fault(428, "Incomplete update")
  for (const id of touched) {
    if (!entries.has(id)) continue
    const item = entries.get(id)
    if (!(item instanceof Y.Map) || item.get("id") !== id || !(item.get("text") instanceof Y.Text))
      throw new Fault(422, "Invalid object structure")
    const text = item.get("text") as Y.Text
    if (text.length > 100_000 || item.size > Object.keys(fields.shape).length || item._length !== 0)
      throw new Fault(422, "Invalid object structure")
    const content = text.toString()
    if (text.constructor !== Y.Text || text.length !== content.length ||
        Object.keys(text.getAttributes()).length ||
        text.toDelta().some((part: {attributes?: unknown}) => part.attributes))
      throw new Fault(422, "Expected plain text")
    // Only touched objects are inspected. Reject nested values under scalar
    // fields before any recursive conversion or JSON serialization.
    const value = Object.create(null)
    value.text = content
    for (const [key, field] of item) {
      if (key === "text") continue
      if (!Object.hasOwn(fields.shape,key) || (typeof field === "object" && field !== null))
        throw new Fault(422, "Invalid object field")
      value[key] = field
    }
    fields.parse(value)
  }
}
