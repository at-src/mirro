import { bounds, colors, end, extent, line, ordered, overlaps, sizes } from './model'
import type { Box, Camera, Item, Items, Point } from './model'

export const ink = '#282633'
export const accent = '#6545ed'
export const font = '"Inter Variable", Inter, Arial, sans-serif'
function preferredSize(r: Item) {
  if (r.fontSize) return r.fontSize
  if (r.type === 'sticky') {
    // Doubling both dimensions doubles the font. Limit very narrow notes
    // by their short side so stretching one edge doesn't overwhelm the text.
    const [w,h] = sizes.sticky
    const scale = Math.sqrt(Math.max(0,(r.w/w)*(r.h/h)))
    return Math.max(12,Math.round(Math.min(20*scale,r.w/4,r.h/4,512)))
  }
  return r.type === 'text' ? 24 : r.type === 'frame' || r.type === 'connector' ? 14 : 17
}
export const fill = (r: Item) => /^#[a-f0-9]{3,8}$/i.test(r.color || '') ? r.color! : colors[r.type]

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
    lines[n-1] = Array.from(lines[n-1]).slice(0,-1).join('') + '…'
  }
  return {lines,overflow}
}

// The input, canvas and exporters use the same unscaled line boxes.
const labels = new WeakMap<Item, ReturnType<typeof layout>>()
function layout(r:Item) {
  const text = r.type === 'text', frame = r.type === 'frame'
  const inset = text ? 2 : frame ? 1 : 12 + (r.type === 'ellipse' ? r.w * .14 : 0)
  const width = Math.max(1, r.w - inset * 2)
  const atSize = (size:number) => {
    const step = size * 1.3
    const limit = frame || r.type === 'connector' ? 1 : Math.max(1, Math.floor(r.h / step))
    return {size,step,...wrap(r,size,width,limit)}
  }
  let result = atSize(preferredSize(r))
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

// A manually widened label can have a lot of empty space after its text.
// Use the visible lines for frame membership without changing its wrap width.
export function textCenter(r:Item):Point {
  const {lines,step,top,inset,size}=textLayout(r)
  useFont(size)
  let width=0
  for (const line of lines) width=Math.max(width,measure.measureText(line).width)
  return {x:r.x+inset+width/2,y:r.y+top+step*lines.length/2}
}

// Use identical vector geometry in Konva, SVG, PNG and PDF.
type Painter = {
  path: (d:string, color:string, stroke?:string, width?:number) => void
  text: (text:string, at:Point, size:number, color:string, left:boolean) => void
}

function rect({x,y,w,h}:Box, radius:number) {
  const r = Math.max(0,Math.min(radius,w/2,h/2))
  return 'M'+(x+r)+' '+y+'h'+(w-2*r)+'q'+r+' 0 '+r+' '+r+'v'+(h-2*r)+'q0 '+r+' '+(-r)+' '+r+'h'+(2*r-w)+'q'+(-r)+' 0 '+(-r)+' '+(-r)+'v'+(2*r-h)+'q0 '+(-r)+' '+r+' '+(-r)+'Z'
}

function paint(out: Painter, r: Item, items:Items, showText:boolean, zoom:number) {
  const { x,y,w,h,type } = r
  const color = fill(r)
  let at = {x:x+w/2, y:y+h/2}
  if (type === 'connector') {
    const [a,b] = line(r,items)
    const angle = Math.atan2(b.y-a.y,b.x-a.x)
    const tip = (ang:number) => (b.x - 13*Math.cos(ang))+' '+(b.y - 13*Math.sin(ang))
    out.path('M'+a.x+' '+a.y+'L'+b.x+' '+b.y+'M'+tip(angle-.48)+'L'+b.x+' '+b.y+'L'+tip(angle+.48),'none',color,2)
    at = {x:(a.x+b.x)/2,y:(a.y+b.y)/2-12}
  } else if (type === 'ellipse') {
    const arc = 'a'+w/2+' '+h/2+' 0 1 0 '
    out.path('M'+x+' '+at.y+arc+w+' 0'+arc+(-w)+' 0Z',color,'#56526a',1.5)
  } else if (type === 'frame') {
    out.path(rect(r,6),color+'75','#aaa7b9',1)
    at = {x:x+1,y:y-13}
  } else if (type === 'sticky') {
    if (zoom > .28) out.path(rect({...r,y:y+3},4),'#342d2817')
    out.path(rect(r,4),color,'#0000000d',1)
  } else if (type === 'rect') {
    out.path(rect(r,9),color,'#56526a',1.5)
  }
  if (!r.text || !showText || zoom * preferredSize(r) < 3) return
  const {lines,step,top,inset,left,size} = textLayout(r)
  if (zoom * size < 3) return
  if (type !== 'connector') at = {x:left ? x+inset : x+w/2,y:y+top+step/2}
  lines.forEach((s,i) => out.text(s,{x:at.x,y:at.y+i*step},
    size,type === 'text' ? color : ink,left))
}

function canvasPainter(ctx:CanvasRenderingContext2D): Painter {
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.textBaseline = 'alphabetic'
  const offsets = new Map<number,number>()
  return {
    path(d,color,stroke,width=1) {
      const p = new Path2D(d)
      if (color !== 'none') {
        ctx.fillStyle = color
        ctx.fill(p)
      }
      if (stroke) {
        ctx.lineWidth = width
        ctx.strokeStyle = stroke
        ctx.stroke(p)
      }
    },
    text(s,p,size,color,left) {
      ctx.fillStyle = color
      ctx.textAlign = left ? 'left' : 'center'
      ctx.font = '500 '+size+'px '+font
      // DOM line boxes center the font's ascent and descent, whereas the
      // canvas "middle" baseline centers the em square.
      if (!offsets.has(size)) {
        const metrics = ctx.measureText('Hg')
        offsets.set(size,(metrics.fontBoundingBoxAscent-metrics.fontBoundingBoxDescent)/2)
      }
      ctx.fillText(s,p.x,p.y+offsets.get(size)!)
    },
  }
}

// Paint transient outlines only on the interactive canvas, never into exports.
function highlight(ctx:CanvasRenderingContext2D,r:Item,items:Items,zoom:number) {
  const gap = 3/zoom
  ctx.beginPath()
  if (r.type==='connector') {
    const [a,b] = line(r,items)
    ctx.moveTo(a.x,a.y)
    ctx.lineTo(b.x,b.y)
  } else if (r.type==='ellipse') {
    ctx.ellipse(r.x+r.w/2,r.y+r.h/2,Math.abs(r.w)/2+gap,Math.abs(r.h)/2+gap,0,0,Math.PI*2)
  } else {
    const radius = r.type==='rect' ? 9 : r.type==='frame' ? 6 : 4
    ctx.roundRect(r.x-gap,r.y-gap,r.w+2*gap,r.h+2*gap,radius+gap)
  }
  ctx.lineWidth = (r.type==='connector' ? 4 : 2)/zoom
  ctx.strokeStyle = r.type==='frame' ? accent : accent+'b3'
  ctx.stroke()
}

export function render(ctx:CanvasRenderingContext2D, cam:Camera, size:Point, list:Item[], items:Items, editing?:string, highlighted?:Set<string>) {
  const {x,y,zoom} = cam
  const viewport = { x: (-x - 48)/zoom, y: (-y - 48)/zoom, w: (size.x+96)/zoom, h: (size.y+96)/zoom }
  ctx.save()
  ctx.translate(x,y)
  ctx.scale(zoom,zoom)
  const painter = canvasPainter(ctx)
  for (const r of list) {
    if (!overlaps(viewport,bounds(r,items))) continue
    paint(painter,r,items,r.id !== editing,zoom)
    if (highlighted?.has(r.id)) highlight(ctx,r,items,zoom)
  }
  ctx.restore()
}

export function handles(r:Item, items:Items): Point[] {
  if (r.type === 'connector') return line(r,items)
  const b = end(r)
  return [r, {x:b.x,y:r.y}, b, {x:r.x,y:b.y}]
}

export type Format = 'png'|'pdf'|'svg'
function download(name:string, blob:Blob) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = 'Mirro.' + name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 60000)
}
function escapeXML(s:string) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
}
export async function exportBoard(items:Items, format:Format) {
  const list = ordered(items)
  const b = list.length ? extent(list,items) : {x:0,y:0,w:1024,h:768}
  const w = b.w+96, h = b.h+96, x = 48-b.x, y = 48-b.y
  if (format === 'svg') {
    let svg = '<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'" viewBox="0 0 '+w+' '+h+'"><rect width="100%" height="100%" fill="white"/><g transform="translate('+x+' '+y+')" stroke-linecap="round" stroke-linejoin="round">'
    const out:Painter = {
      path(d,color,stroke='none',width=1) {
        svg += '<path d="'+d+'" fill="'+color+'" stroke="'+stroke+'" stroke-width="'+width+'"/>'
      },
      text(s,p,size,color,left) {
        svg += '<text x="'+p.x+'" y="'+p.y+'" text-anchor="'+(left?'start':'middle')+'" dominant-baseline="middle" font-weight="500" font-size="'+size+'" fill="'+color+'" font-family="Inter, Arial, sans-serif">'+escapeXML(s)+'</text>'
      },
    }
    for (const r of list) paint(out,r,items,true,1)
    download(format, new Blob([svg+'</g></svg>'],{type:'image/svg+xml'}))
    return
  }
  const image = document.createElement('canvas')
  // Keep very large whiteboards within a conservative raster allocation.
  const ratio = Math.min(2,8192/w,8192/h,Math.sqrt(24_000_000/(w*h)))
  image.width = Math.max(1,Math.ceil(w*ratio))
  image.height = Math.max(1,Math.ceil(h*ratio))
  const ctx = image.getContext('2d')!
  ctx.fillStyle = 'white'
  ctx.fillRect(0,0,image.width,image.height)
  ctx.scale(ratio,ratio)
  ctx.translate(x,y)
  const out = canvasPainter(ctx)
  for (const r of list) paint(out,r,items,true,1)
  if (format === 'png') {
    image.toBlob(blob => { if (blob) download(format,blob) }, 'image/png')
  } else {
    const {jsPDF} = await import('jspdf')
    const pdf = new jsPDF({unit:'pt',orientation:w>h?'landscape':'portrait',format:[image.width,image.height]})
    pdf.addImage(image.toDataURL('image/jpeg',.95),'JPEG',0,0,image.width,image.height)
    pdf.save('Mirro.pdf')
  }
}
