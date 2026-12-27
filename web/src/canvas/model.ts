import * as Y from 'yjs'

export type Point = { x: number; y: number }
export type Box = Point & { w: number; h: number }
export type Kind = 'sticky' | 'rect' | 'ellipse' | 'text' | 'connector' | 'frame'
export type Item = Box & {
  id: string
  type: Kind
  text: string
  color?: string
  fontSize?: number
  autoWidth?: boolean
  stackOrder?: number
  frameId?: string
  from?: string
  to?: string
}
export type Store = Y.Map<Y.Map<unknown>>
export type Items = Map<string, Item>
export type Camera = Point & { zoom: number }

// randomUUID requires HTTPS. getRandomValues works on an HTTP preview too.
export function randomId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return Array.from(crypto.getRandomValues(new Uint8Array(16)),
    byte => byte.toString(16).padStart(2,'0')).join('')
}

export const textLimit = 100_000
// Unicode mode matches isolated UTF-16 surrogates without breaking pairs.
export function plainText(value:string) {
  return value.replace(/\0/g,'').replace(/[\ud800-\udfff]/gu,'\ufffd')
}

export const colors: Record<Kind, string> = {
  sticky: '#ffeb99', rect: '#d9e8ff', ellipse: '#e7ddff', frame: '#efeff5',
  connector: '#424150', text: '#292736',
}
export const sizes: Record<Kind, [number, number]> = {
  sticky: [184, 168], rect: [200, 116], ellipse: [180, 136], frame: [600, 420],
  connector: [160, 0], text: [248, 56],
}
export function makeItem(type: Kind, x: number, y: number, patch: Partial<Item> = {}): Item {
  const [w, h] = sizes[type]
  return { id: randomId(), x, y, w, h, type, text: type === 'frame' ? 'Frame' : '', color: colors[type], ...patch }
}

export function insert(store: Store, item: Item) {
  const obj = new Y.Map<unknown>()
  for (const [key, value] of Object.entries(item)) {
    if (value !== undefined) obj.set(key, key === 'text' ? new Y.Text(plainText(item.text)) : value)
  }
  store.set(item.id, obj)
}

function splitsPair(text:string, index:number) {
  return index > 0 && (text.codePointAt(index-1) ?? 0) > 0xffff
}

// Patch the edited interval only. Unchanged characters retain their Yjs IDs.
export function replaceText(text: Y.Text, value: string) {
  const old = text.toString()
  let a = 0
  while (a < old.length && old[a] === value[a]) a++
  // Y.Text counts UTF-16 code units and replaces split surrogate pairs with U+FFFD.
  // Expand either boundary that would bisect a non-BMP character.
  if (splitsPair(old,a) || splitsPair(value,a)) a--
  let z = 0
  while (old.length - z > a && value.length - z > a && old[old.length - z - 1] === value[value.length - z - 1]) z++
  if (splitsPair(old,old.length-z) || splitsPair(value,value.length-z)) z--
  if (old.length > a + z) text.delete(a, old.length - a - z)
  if (value.length > a + z) text.insert(a, value.slice(a, value.length - z))
}

export function contains(r: Box, p: Point, margin = 0) {
  return p.x >= r.x - margin && p.y >= r.y - margin && p.x <= r.x + r.w + margin && p.y <= r.y + r.h + margin
}
export function overlaps(r: Box, b: Box) {
  return r.x <= b.x + b.w && r.x + r.w >= b.x && r.y <= b.y + b.h && r.y + r.h >= b.y
}
export function center(r: Box): Point { return { x: r.x + r.w / 2, y: r.y + r.h / 2 } }
export function end(r: Box): Point { return { x: r.x + r.w, y: r.y + r.h } }
export function delta(a: Point, b: Point): Point { return { x: a.x-b.x, y: a.y-b.y } }
export function box(a: Point, b: Point): Box {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x-b.x), h: Math.abs(a.y-b.y) }
}

function corner(r:Item) {
  return Math.min(Math.abs(r.w)/2,Math.abs(r.h)/2,r.type==='rect'?9:r.type==='sticky'?4:0)
}
function anchor(r: Item, toward: Point): Point {
  const c = center(r)
  const { x, y } = delta(toward, c)
  const dx = 2*x / Math.max(1,r.w), dy = 2*y / Math.max(1,r.h)
  const scale = r.type === 'ellipse' ? Math.hypot(dx,dy) : Math.max(Math.abs(dx),Math.abs(dy))
  if (!scale) return c
  const radius=corner(r)
  const cx=r.w/2-radius, cy=r.h/2-radius
  if (radius && Math.abs(x/scale)>cx && Math.abs(y/scale)>cy) {
    // The ray crosses a rounded corner. Intersect its quarter circle.
    const length=Math.hypot(x,y), u=Math.abs(x)/length, v=Math.abs(y)/length
    const distance=cx*u+cy*v+Math.sqrt(Math.max(0,radius**2-(cx*v-cy*u)**2))
    return {x:c.x+x/length*distance,y:c.y+y/length*distance}
  }
  return { x: c.x + x / scale, y: c.y + y / scale }
}

// Loose ends use absolute coordinates, attached ends intersect the live outline.
export function line(r: Item, items: Items): [Point, Point] {
  const a = r.from ? items.get(r.from) : undefined
  const b = r.to ? items.get(r.to) : undefined
  return [a ? anchor(a,b ? center(b) : end(r)) : r, b ? anchor(b,a ? center(a) : r) : end(r)]
}

export function commentAnchor(r:Item, items:Items):Point {
  if (r.type==='connector') return center(bounds(r,items))
  if (r.type==='ellipse') {
    // The 45-degree point on the ellipse, rather than the empty box corner.
    const offset = Math.SQRT1_2 / 2
    return {x:r.x+r.w*(.5+offset),y:r.y+r.h*(.5-offset)}
  }
  return {x:r.x+r.w,y:r.y}
}

// Distance to the filled shape. Use the ellipse's closest point for snapping:
// extending its radii by a fixed amount would miss very flat ellipses.
function shapeDistance(r:Item,p:Point) {
  const a=Math.abs(r.w)/2, b=Math.abs(r.h)/2
  const x=Math.abs(p.x-r.x-r.w/2), y=Math.abs(p.y-r.y-r.h/2)
  if (r.type!=='ellipse' || !a || !b) {
    const radius=corner(r)
    return Math.max(0,Math.hypot(Math.max(0,x-a+radius),Math.max(0,y-b+radius))-radius)
  }
  if (Math.hypot(x/a,y/b)<=1) return 0
  // The normal through the closest point passes through the pointer.
  // Solve for the non-negative offset along that normal by bisection.
  let low=0, high=Math.hypot(a*x,b*y)
  for (let i=0;i<32;i++) {
    const t=(low+high)/2
    if (Math.hypot(a*x/(a*a+t),b*y/(b*b+t))>1) low=t
    else high=t
  }
  return Math.hypot(x*high/(a*a+high),y*high/(b*b+high))
}

export function connectorTarget(list:Item[],p:Point,zoom:number,avoid?:string) {
  let best:Item|undefined, distance=16/zoom
  for (let i=list.length-1;i>=0;i--) {
    const r=list[i]
    if (r.id===avoid || r.type==='connector' || r.type==='frame' || !contains(r,p,distance)) continue
    const d=shapeDistance(r,p)
    if (!d) return r
    if (d<distance || (!best && d<=distance+1e-6)) {
      best=r
      distance=d
    }
  }
  return best
}

export function bounds(r: Item, items: Items): Box {
  return r.type === 'connector' ? box(...line(r,items)) : r
}
export function extent(list: Item[], items: Items): Box {
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity
  for (const r of list) {
    const b = bounds(r,items)
    x = Math.min(x,b.x)
    y = Math.min(y,b.y - (r.type === 'frame' ? 28 : 0))
    right = Math.max(right,b.x+b.w)
    bottom = Math.max(bottom,b.y+b.h)
  }
  return { x, y, w: right - x, h: bottom - y }
}

export function hit(r: Item, p: Point, items: Items, zoom: number) {
  if (r.type === 'connector') {
    const [a,b] = line(r,items)
    const { x,y } = delta(b,a)
    const t = Math.min(1, Math.max(0, ((p.x-a.x)*x + (p.y-a.y)*y)/(x*x + y*y || 1)))
    return Math.hypot(p.x - a.x - t*x, p.y - a.y - t*y) <= 7 / zoom
  }
  if (r.type === 'frame') return contains(r,p,6/zoom) || contains({x:r.x,y:r.y-28,w:r.w,h:28},p)
  if (r.type === 'ellipse') {
    const d = delta(p,center(r))
    return Math.hypot(2*d.x/r.w, 2*d.y/r.h) <= 1
  }
  return contains(r,p)
}

// Do not depend on Y.Map insertion order. Concurrent inserts may arrive in different orders.
export function ordered(items: Items): Item[] {
  const layer = (r: Item) => r.type === 'frame' ? 0 : r.type === 'connector' ? 1 : 2
  return [...items.values()].sort((a,b) => layer(a) - layer(b)
    || (a.stackOrder ?? 0) - (b.stackOrder ?? 0)
    || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1))
}

export function framePoint(child:Item, items:Items, textCenter:(item:Item)=>Point) {
  return child.type==='text' && child.text ? textCenter(child) : center(bounds(child,items))
}

export function frameContents(ids: string[], items: Items, textCenter:(item:Item)=>Point) {
  const all = new Set(ids)
  for (const id of ids) {
    const f = items.get(id)
    if (f?.type !== 'frame') continue
    for (const child of items.values()) {
      if (child.type === 'frame') continue
      if (contains(f,framePoint(child,items,textCenter))) all.add(child.id)
    }
  }
  return [...all]
}

export function duplicate(list: Item[], offset: Point) {
  const ids = new Map(list.map(r => [r.id, randomId()]))
  const remap = (id?: string) => id ? ids.get(id) : undefined
  return list.map(r => ({
    ...r, id: ids.get(r.id)!, x:r.x + offset.x, y:r.y + offset.y,
    from: remap(r.from), to: remap(r.to), frameId: remap(r.frameId),
  }))
}

export function template(name: 'retro' | 'journey', p: Point): Item[] {
  const labels = name === 'retro'
    ? ['What went well?', "What didn't go well?", 'What can we improve?', 'Action items']
    : ['Awareness','Consideration','Onboarding','Usage','Retention','Pain points','Opportunities']
  const notes = ['#b6eed8','#ffc9ca','#ffeb99','#d9e8ff','#e7ddff','#ffdcc2','#c2eff4']
  const prompts = name === 'retro'
    ? ['Celebrate a win', 'Describe a challenge', 'Suggest an experiment', 'Name an owner and next step']
    : ['How do people discover us?', 'What do they compare?', 'What is their first step?', 'What do they do most?', 'Why do they return?', 'Where do they struggle?', 'What could we change?']
  return labels.flatMap((text,i) => {
    const x = p.x + i * 268, y = p.y
    const frame = makeItem('frame',x,y,{w:248,h:424,text})
    return [frame, makeItem('sticky',x+24,y+28,{w:200,text:prompts[i],color:notes[i],frameId:frame.id})]
  })
}
