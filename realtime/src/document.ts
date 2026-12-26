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
  frameId: identifier.nullable().optional(),
  from: identifier.nullable().optional(),
  to: identifier.nullable().optional(),
}).passthrough()

const changes = shape.partial().omit({ id: true })
const fields = shape.extend({ id: identifier })
const aiEdit = z.object({
  job_id: identifier, generation: z.number().int().positive(),
  create: z.array(shape).max(500).default([]),
  update: z.array(changes.extend({ id: identifier })).max(500).default([]),
})
type Entry = Record<string, unknown>
export type Edit = z.infer<typeof aiEdit>
export type Inverse = { id: string, before: Entry | null, after: Entry }
export const parseEdit = (data: unknown) => aiEdit.parse(data)

export function objects(doc: Y.Doc) {
  return doc.getMap<Y.Map<unknown>>("objects")
}

export function readAll(doc: Y.Doc) {
  return Array.from(objects(doc).values(), (obj) => obj.toJSON())
}

function setFields(map: Y.Map<unknown>, data: Entry) {
  for (const [key, value] of Object.entries(data)) {
    if (key === "id" || key === "__proto__" || key === "constructor" || key === "prototype") continue
    if (value === undefined) {
      map.delete(key)
    } else if (key === "text") {
      const content = map.get("text")
      if (content instanceof Y.Text) {
        if (content.toString() !== value) {
          content.delete(0, content.length)
          content.insert(0, String(value))
        }
      } else map.set("text", new Y.Text(String(value)))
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
  if (data.type && data.type !== item.get("type")) throw new Fault(422, "Cannot change type")
  setFields(item, data)
  return { id }
}

export function applyEdit(doc: Y.Doc, edit: Edit): Inverse[] {
  const inverse: Inverse[] = []
  for (const data of edit.update) {
    const { id, ...patch } = data
    const before = find(doc, id).toJSON()
    patchObject(doc, id, patch)
    inverse.push({ id, before, after: patch })
  }
  for (const data of edit.create) {
    const { id } = createObject(doc, data)
    inverse.push({ id, before: null, after: find(doc, id).toJSON() })
  }
  return inverse
}

export function undoEdit(doc: Y.Doc, inverse: Inverse[]) {
  // An AI-created shape is removed only when unmodified. For existing shapes
  // compare fields independently so a later human edit survives a shared undo.
  for (const { id, before, after } of [...inverse].reverse()) {
    const item = objects(doc).get(id)
    if (!item) continue
    const current = item.toJSON()
    if (before === null) {
      if (isDeepStrictEqual(current, after)) objects(doc).delete(id)
      continue
    }
    for (const key of Object.keys(after)) {
      if (isDeepStrictEqual(current[key], after[key])) setFields(item, { [key]: before[key] })
    }
  }
}

export function applyBrowserUpdate(doc: Y.Doc, update: Uint8Array) {
  const entries = objects(doc)
  const touched = new Set<string>()
  const collect = (events: Y.YEvent<any>[]) => {
    for (const event of events) {
      if (event.path.length) touched.add(String(event.path[0]))
      else for (const key of event.changes.keys.keys()) touched.add(key)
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
  for (const id of touched) {
    const item = entries.get(id)
    if (!item) continue
    if (!(item instanceof Y.Map) || item.get("id") !== id || !(item.get("text") instanceof Y.Text))
      throw new Fault(422, "Invalid object structure")
    fields.parse(item.toJSON())
  }
}
