import type { Box, Item, Items, Point } from './model'

export const defaultStickySize:[number,number] = [184,168]
export const font = '"Inter Variable", Inter, Arial, sans-serif'
export function preferredSize(r: Item) {
  if (r.fontSize) return r.fontSize
  if (r.type === 'sticky') {
    // Doubling both dimensions doubles the font. Limit very narrow notes
    // by their short side so stretching one edge doesn't overwhelm the text.
    const [w,h] = defaultStickySize
    const scale = Math.sqrt(Math.max(0,(r.w/w)*(r.h/h)))
    return Math.max(12,Math.round(Math.min(20*scale,r.w/4,r.h/4,512)))
  }
  return r.type === 'text' ? 24 : r.type === 'frame' || r.type === 'connector' ? 14 : 17
}

const measure = document.createElement('canvas').getContext('2d')!
function useFont(size:number) {
  measure.font = '500 ' + size + 'px ' + font
}

function wrap(r: Item, size:number, w:number, n:number) {
  const lines: string[] = []
  useFont(size)
  for (const p of r.text.split('\n')) {
    let s = ''
    for (const word of p.split(/(\s+)/)) {
      if (s && measure.measureText(s+word).width > w) {
        lines.push(s.trimEnd())
        s = ''
      }
      if (lines.length >= n) break
      if (measure.measureText(word).width > w) {
        for (const char of word) {
          if (s && measure.measureText(s+char).width > w) {
            lines.push(s)
            s = ''
          }
          if (lines.length >= n) break
          s += char
        }
      } else if (s || word.trim()) s += word
    }
    lines.push(s)
    if (lines.length > n) break
  }
  const overflow = lines.length > n
  if (overflow) {
    lines.length = n
    const last = Array.from(lines[n-1].trimEnd())
    while (last.length && measure.measureText(last.join('')+'…').width > w) last.pop()
    lines[n-1] = last.join('') + '…'
  }
  return {lines,overflow}
}

// The input, canvas and exporters use the same unscaled line boxes.
const labels = new WeakMap<Item, ReturnType<typeof layout>>()
function layout(r:Item) {
  const text = r.type === 'text', frame = r.type === 'frame'
  // A centered rectangle scaled by 1/sqrt(2) on each axis has its corners
  // on the ellipse. Inset first to allow for the stroke and glyph overhang.
  const ellipse = r.type === 'ellipse'
  const padding = Math.min(8,Math.min(r.w,r.h)*.08)
  const inset = text ? 2 : frame ? 1 : ellipse ? (r.w-(r.w-2*padding)*Math.SQRT1_2)/2 : 12
  const width = Math.max(1, r.w - inset * 2)
  const height = ellipse ? Math.max(1,(r.h-2*padding)*Math.SQRT1_2) : r.h
  const atSize = (size:number) => {
    const step = size * 1.3
    const limit = frame || r.type === 'connector' ? 1 : Math.max(1, Math.floor(height / step))
    return {size,step,...wrap(r,size,width,limit)}
  }
  // If even one line cannot fit, constrain its display only. The user's
  // font setting remains intact when the ellipse grows again.
  const requested = preferredSize(r)
  let result = atSize(ellipse ? Math.min(requested,Math.max(1,Math.floor(Math.min(width,height/1.3)))) : requested)
  if (r.type === 'sticky' && !r.fontSize && result.overflow && result.size > 12) {
    // Only measure extra sizes when a longer note would be cut off.
    let low = 12, high = result.size - 1
    while (low < high) {
      const mid = Math.ceil((low+high)/2)
      if (atSize(mid).overflow) high = mid-1
      else low = mid
    }
    result = atSize(low)
  }
  const {size,step,lines} = result
  const top = text ? 2 : frame ? -13 - step/2 : (r.h - lines.length * step)/2
  return {size,lines,step,top,width,inset,left:text || frame}
}
export function textLayout(r:Item) {
  let value = labels.get(r)
  if (!value) {
    value = layout(r)
    labels.set(r,value)
  }
  return value
}

// Persist dimensions with the originating edit so connectors, selection and
// undo use the same geometry on other clients, even when they lack the font.
export function fitText(r:Item) {
  const size = preferredSize(r)
  let w = r.w
  if (r.autoWidth) {
    useFont(size)
    let longest = Math.min(size,16)
    for (const line of r.text.split('\n')) {
      longest = Math.max(longest,measure.measureText(line).width)
      if (longest >= 600) break
    }
    w = Math.ceil(Math.min(600,longest))+6
  }
  const count = wrap(r,size,Math.max(1,w-4),Infinity).lines.length
  return {w,h:Math.ceil(count*size*1.3)+4}
}

// The worker cannot measure the browser font. Its summary uses a 600-wide
// frame, a 24px side inset and a 62px title clearance (api/plans.py).
// Refine only that layout in the view. Writing a size back on open would
// turn an untouched AI result into a human edit during shared undo.
export function fitSummary(items:Items, body:Item, heights:WeakMap<Item,number>) {
  const frame=body.frameId && items.get(body.frameId)
  if (!frame || frame.type!=='frame' || frame.text!=='Board summary' ||
      frame.w!==600 || body.w!==552 || Math.abs(body.x-frame.x-24)>.01 ||
      Math.abs(body.y-frame.y-62)>.01) return
  // Leave manually resized frames alone. Editing the text can change its
  // stored height, while the original frame still has the worker estimate.
  let h=heights.get(body)
  if (h===undefined) {
    h=fitText(body).h
    heights.set(body,h)
  }
  const estimatedHeight=frame.h-88
  if (estimatedHeight!==body.h && (body.h!==h || (estimatedHeight-30)%26!==0)) return
  items.set(body.id,{...body,h})
  items.set(frame.id,{...frame,h:62+h+24})
}

// Keep a manually chosen wrap width, but ignore the unused part when
// connecting to text or deciding which frame contains the label.
const measured = new WeakMap<Item,Box>()
export function labelBounds(r:Item):Box {
  const existing = measured.get(r)
  if (existing) return existing
  const {lines,step,top,inset,size} = textLayout(r)
  useFont(size)
  let width = 0
  for (const line of lines) width = Math.max(width,measure.measureText(line).width)
  const box = {x:r.x,y:r.y,w:Math.min(r.w,width+2*inset),h:Math.min(r.h,step*lines.length+2*top)}
  measured.set(r,box)
  return box
}
export function textCenter(r:Item):Point {
  const box = labelBounds(r)
  return {x:box.x+box.w/2,y:box.y+box.h/2}
}
