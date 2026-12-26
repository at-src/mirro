import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import * as Y from "yjs"
import { z } from "zod"

export class Fault extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const coordinate = z.number().finite().min(-1e9).max(1e9)
const shape = z.object({
  id: identifier.optional(),
  type: z.enum(["sticky", "rect", "ellipse", "text", "connector", "frame"]),
  x: coordinate, y: coordinate, w: coordinate, h: coordinate,
  text: z.string().max(100_000).default(""),
  color: z.string().max(64).optional(),
  fontSize: z.number().positive().max(512).optional(),
  stackOrder: z.number().finite().optional(),
  frameId: identifier.nullable().optional(),
  from: identifier.nullable().optional(),
  to: identifier.nullable().optional(),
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
  setFields(item, data)
  return { id }
}

// A user may delete and recreate a shape with the same external ID. The
// nested map's Yjs ID survives snapshots but changes on replacement.
function identity(item: Y.Map<unknown>) {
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

export function undoEdit(doc: Y.Doc, inverse: Inverse[]) {
  // An AI-created shape is removed only when unmodified. For existing shapes
  // compare fields independently so a later human edit survives a shared undo.
  const remove = new Set<string>()
  for (const { id, identity: original, before, after } of [...inverse].reverse()) {
    const item = objects(doc).get(id)
    if (!item || (original && identity(item) !== original)) continue
    const current = item.toJSON()
    if (before === null) {
      if (isDeepStrictEqual(current, after)) remove.add(id)
      continue
    }
    for (const key of Object.keys(after)) {
      if (isDeepStrictEqual(current[key], after[key])) setFields(item, { [key]: before[key] })
    }
  }
  if (!remove.size) return
  // Preserve endpoints referenced by a later human connector. A retained
  // summary stays editable as loose text when its AI frame is removed.
  const entries = objects(doc)
  entries.forEach((item, id) => {
    if (remove.has(id) || item.get("type") !== "connector") return
    for (const key of ["from","to"]) {
      const target = item.get(key)
      if (typeof target === "string") remove.delete(target)
    }
  })
  for (const id of remove) entries.delete(id)
  entries.forEach(item => {
    const frame = item.get("frameId")
    if (typeof frame === "string" && remove.has(frame)) item.delete("frameId")
  })
}

export function applyBrowserUpdate(doc: Y.Doc, update: Uint8Array) {
  const entries = objects(doc)
  const touched = new Set<string>()
  const collect = (events: Y.YEvent<any>[]) => {
    for (const event of events) {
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
  if (doc.share.size !== 1) throw new Fault(422, "Unexpected document root")
  // An out-of-order frame can leave missing dependencies in Yjs memory
  // without producing a persistable delta. Roll back and request a fresh diff.
  if (doc.store.pendingStructs || doc.store.pendingDs) throw new Fault(428, "Incomplete update")
  for (const id of touched) {
    if (!entries.has(id)) continue
    const item = entries.get(id)
    if (!(item instanceof Y.Map) || item.get("id") !== id || !(item.get("text") instanceof Y.Text))
      throw new Fault(422, "Invalid object structure")
    const text = item.get("text") as Y.Text
    if (text.length > 100_000 || item.size > Object.keys(fields.shape).length)
      throw new Fault(422, "Invalid object structure")
    // Only touched objects are inspected. Reject nested values under scalar
    // fields before any recursive conversion or JSON serialization.
    const value = Object.create(null)
    for (const [key, field] of item) {
      if (key === "text") continue
      if (!Object.hasOwn(fields.shape,key) || (typeof field === "object" && field !== null))
        throw new Fault(422, "Invalid object field")
      value[key] = field
    }
    fields.parse(value)
  }
}
