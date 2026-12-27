import {
  forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type PointerEvent as Pointer, type ReactNode,
} from 'react'
import { Stage, Layer, Shape } from 'react-konva'
import {
  ArrowUpRight, Circle, Copy, Frame, Hand, Lock, LockOpen, Maximize, MessageCircle, Minus, MousePointer2, Pencil,
  Plus, Redo2, Square, StickyNote, Trash2, Type, Undo2, type LucideIcon
} from 'lucide-react'
import type { Awareness } from 'y-protocols/awareness'
import type * as Y from 'yjs'
import {
  attachmentAngle, bounds, box, center, commentAnchor, connectorShape, connectorTarget, contains, delta, duplicate, extent, frameContents, framePoint, hit, insert, line,
  makeItem, ordered, overlaps, sizes, template, type Box, type Camera, type Item, type Items, type Kind, type Point,
} from './model'
import { accent, exportBoard, fill, handles, render, type Format } from './render'
import { fitText, preferredSize, textCenter, textLayout } from './labels'
import { PeerCursors, TextEdit, useHistory, useItems, usePointerPresence } from './shared'
import './canvas.css'

type Tool = 'select' | 'pan' | 'comment' | Kind
type Props = {
  doc:Y.Doc; awareness:Awareness; online?:boolean; canEdit:boolean; canComment:boolean
  onSelect:(ids:string[])=>void; onComment:(id:string)=>void; comments:Record<string,number>
  preserved?:string[]
}
export type CanvasHandle = {
  undo:()=>void; redo:()=>void; fit:()=>void; focus:(id:string)=>void
  sticky:(text:string)=>void; template:(name:'retro'|'journey')=>void
  exportAs:(format:Format)=>Promise<void>; commentMode:()=>void
}

const tools:[Tool,LucideIcon,string,string][] = [
  ['select',MousePointer2,'Select','V'],['pan',Hand,'Pan','H'],
  ['sticky',StickyNote,'Sticky note','N'],['text',Type,'Text','T'],
  ['rect',Square,'Rectangle','R'],['ellipse',Circle,'Ellipse','O'],
  ['connector',ArrowUpRight,'Connector','L'],['frame',Frame,'Frame','F'],
  ['comment',MessageCircle,'Comment','C'],
]
const fills = ['#ffeb99','#ffcca5','#ffbbd3','#e7ddff','#bfdbff','#aae8d4','#fffaf3']
const inks = ['#292736','#9b4426','#b13a7b','#6545ed','#266cda','#008167','#8d8999']
type Gesture =
  | {mode:'pan'; start:Point; camera:Camera}
  | {mode:'select'; start:Point; keep:string[]}
  | {mode:'move'; start:Point; original:Item[]}
  | {mode:'resize'; start:Point; original:Item; index:number}
  | {mode:'insert'; start:Point; item:Item}
  | {mode:'pinch'; start:Point; distance:number; camera:Camera}

function limit(z:number) { return Math.min(5,Math.max(.03,z)) }
function world(p:Point,c:Camera):Point { return {x:(p.x-c.x)/c.zoom,y:(p.y-c.y)/c.zoom} }
function screen(p:Point,c:Camera):Point { return {x:c.x+p.x*c.zoom,y:c.y+p.y*c.zoom} }
function at(world:Point,screen:Point,zoom:number):Camera {
  return {x:screen.x-world.x*zoom,y:screen.y-world.y*zoom,zoom}
}
function dist(a:Point,b:Point) { return Math.hypot(a.x-b.x,a.y-b.y) }
function pair(points:Map<number,Point>) {
  const [a,b] = points.values()
  return {mid:center(box(a,b)),distance:Math.max(1,dist(a,b))}
}
function pick(ids:string[],items:Items) {
  return ids.map(id=>items.get(id)).filter((i):i is Item=>!!i)
}

function framePreview(active:Item[], ghosts:Item[], moving:boolean, view:Items) {
  const frames = (ghosts.length ? ghosts : active).filter(r=>r.type==='frame')
  if (frames.length && moving && ghosts.length) {
    // A move carries the set picked at pointer-down, even over new objects.
    return new Set(ghosts.map(r=>r.id))
  }
  if (!frames.length && ghosts.length) {
    const points = ghosts.map(r=>framePoint(r,view,textCenter))
    for (const r of view.values()) {
      if (r.type==='frame' && points.some(p=>contains(r,p))) frames.push(r)
    }
  }
  if (frames.length) return new Set(frameContents(frames.map(f=>f.id),view,textCenter))
}

function SelectionToolbar({area,viewport,hasPin,children}:{
  area:{left:number;top:number;width:number;height:number}
  viewport:Point; hasPin:boolean; children:ReactNode
}) {
  const ref=useRef<HTMLDivElement>(null)
  const [size,setSize]=useState({w:0,h:0})
  useLayoutEffect(()=>{
    const el=ref.current!
    function measure() { setSize({w:el.offsetWidth,h:el.offsetHeight}) }
    measure()
    const observer=new ResizeObserver(measure)
    observer.observe(el)
    return ()=>observer.disconnect()
  },[])
  // The palette lives in screen pixels. Leave the left tool rail accessible.
  const right=viewport.x-size.w-10
  const left=Math.max(10,Math.min(right,Math.max(78,area.left+(area.width-size.w)/2)))
  const above=area.top-size.h-(hasPin?36:14)
  const below=area.top+area.height+14
  const bottom=viewport.y-size.h-10
  const top=above>=10 ? Math.min(above,bottom) : below<=bottom ? Math.max(10,below) : 10
  return <div ref={ref} className="mc-actions mc-float" role="toolbar" aria-label="Object actions"
    style={{left,top}}>{children}</div>
}

const Canvas = forwardRef<CanvasHandle,Props>(function Canvas({doc,awareness,online=true,canEdit,canComment,onSelect,onComment,comments,preserved=[]},ref) {
  const store = doc.getMap<Y.Map<unknown>>('objects')
  const items = useItems(store)
  const history = useHistory(store)
  const host = useRef<HTMLDivElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const [keyboardTool,setKeyboardTool] = useState(false)
  const [size,setSize] = useState({x:800,y:600})
  const [cam,setCam] = useState<Camera>({x:92,y:100,zoom:1})
  const [tool,setTool] = useState<Tool>('select')
  const [locked,setLocked] = useState(false)
  const [space,setSpace] = useState(false)
  const spaceHeld = useRef(false)
  const [selected,select] = useState<string[]>([])
  const [editing,edit] = useState<string>()
  const [marquee,setMarquee] = useState<Box>()
  const [ghosts,preview] = useState<Item[]>([])
  const gesture = useRef<Gesture|null>(null)
  const pointers = useRef(new Map<number,Point>())
  const pointer = usePointerPresence(awareness,online)
  const clipboard = useRef<Item[]>([])
  const [hover,setHover] = useState('')
  const [snap,setSnap] = useState<string>()
  const [hint,showHint] = useState(true)
  const base = useMemo(()=>ordered(items),[items])
  const view = useMemo(()=>{
    if (!ghosts.length) return items
    const all = new Map(items)
    ghosts.forEach(o=>all.set(o.id,o))
    return all
  },[items,ghosts])
  const scene = useMemo(()=>view===items ? base : ordered(view),[view,base,items])
  const active = pick(selected,view)
  const single = active.length === 1 ? active[0] : undefined
  const first = active[0]
  const textItem = editing && canEdit ? items.get(editing) : undefined
  const z = cam.zoom
  const allowed = (t:Tool) => t==='pan'||t==='select'||(t==='comment'?canComment:canEdit)
  const middle = {x:size.x/2,y:size.y/2+15}

  useEffect(()=>{ onSelect(selected) },[selected,onSelect])
  useEffect(()=>{
    if (selected.some(id=>!items.has(id))) select(selected.filter(id=>items.has(id)))
    if (editing && !items.has(editing)) edit(undefined)
  },[items,selected,editing])

  useLayoutEffect(()=>{
    const el = host.current!
    const observer = new ResizeObserver(()=>setSize({x:el.clientWidth,y:el.clientHeight}))
    observer.observe(el)
    const wheel = (e:WheelEvent) => {
      // Keep native scrolling in the text editor and tool popovers.
      if (!e.ctrlKey && e.target instanceof Element && e.target.closest('textarea,input,select,button,[role="toolbar"]')) return
      e.preventDefault()
      const r = surface.current!.getBoundingClientRect()
      const pos = {x:e.clientX-r.left,y:e.clientY-r.top}
      // Pinch arrives as Ctrl+wheel. Pixel deltas can come from either a
      // trackpad or a mouse, so never infer zoom from a vertical axis alone.
      const unit = e.deltaMode===1 ? 32 : e.deltaMode===2 ? el.clientHeight : 1
      if (!e.ctrlKey && (e.deltaMode===0 || e.shiftKey || e.deltaX)) {
        const dx = e.shiftKey ? e.deltaX || e.deltaY : e.deltaX
        const dy = e.shiftKey ? 0 : e.deltaY
        setCam(c=>({...c,x:c.x-dx*unit,y:c.y-dy*unit}))
      } else {
        const dy = Math.max(-150,Math.min(150,e.deltaY*unit))
        setCam(c=>at(world(pos,c),pos,limit(c.zoom*Math.exp(-dy*(e.ctrlKey?.009:.002)))))
      }
    }
    el.addEventListener('wheel',wheel,{passive:false})
    return ()=>{ observer.disconnect(); el.removeEventListener('wheel',wheel) }
  },[])

  function commit(fn:()=>void) {
    if (!canEdit) return
    history.ref.current?.stopCapturing()
    doc.transact(fn)
    history.ref.current?.stopCapturing()
  }
  function undo() { if (canEdit) history.ref.current?.undo() }
  function redo() { if (canEdit) history.ref.current?.redo() }
  function change(id:string,patch:Partial<Item>,before?:Item) {
    const r = store.get(id)
    if (!r) return
    for (const [k,v] of Object.entries(patch)) {
      // A remote writer may have updated another axis since pointer-down.
      if (before && before[k as keyof Item] === v) continue
      if (v === undefined) r.delete(k)
      else if (r.get(k) !== v) r.set(k,v)
    }
  }
  function add(list:Item[],repeat=false) {
    if (!canEdit) return
    // Concurrent insertions can tie and are consistently ordered by id.
    let order = base.reduce((max,r)=>Math.max(max,r.stackOrder ?? 0),0)
    commit(()=>list.forEach(r=>insert(store,{...r,stackOrder:++order})))
    select(list.map(r=>r.id))
    if (!repeat) activate('select')
  }
  function fit(list=base) {
    if (!list.length) { setCam({x:92,y:100,zoom:1}); return }
    const b = extent(list,items)
    const zoom = limit(Math.min(1.2,(size.x-162)/Math.max(1,b.w),(size.y-212)/Math.max(1,b.h)))
    setCam(at(center(b),middle,zoom))
  }
  function focus(id:string) {
    const r = items.get(id)
    if (r) {
      fit([r])
      select([id])
    }
  }
  function remove() {
    commit(()=>{
      const ids = new Set(selected)
      for (const r of base) {
        if (ids.has(r.id) || (r.type==='connector' && (ids.has(r.from||'') || ids.has(r.to||'')))) store.delete(r.id)
        else if (r.frameId && ids.has(r.frameId)) change(r.id,{frameId:undefined})
      }
    })
    select([])
  }
  function copy() {
    clipboard.current = pick(frameContents(selected,items,textCenter),items)
  }
  function paste() {
    if (!clipboard.current.length) return
    clipboard.current = duplicate(clipboard.current,{x:24/z,y:24/z})
    add(clipboard.current)
  }
  function zoomTo(zoom:number) { setCam(at(world(middle,cam),middle,limit(zoom))) }
  function activate(t:Tool) {
    if (!allowed(t)) return
    setSnap(undefined)
    // The lock can be armed before choosing a tool, but never transfers
    // from one drawing tool to another.
    if (t==='select' || t==='pan' || t==='comment' || (tool!=='select' && tool!==t)) setLocked(false)
    setTool(t)
    if (t !== 'select') select([])
    if (t !== 'select' && t !== 'pan') showHint(false)
  }
  function finishEdit() {
    edit(undefined)
    history.ref.current?.stopCapturing()
  }
  function beginEdit(r?:Item) {
    if (r && canEdit && r.type!=='connector') {
      history.ref.current?.stopCapturing()
      edit(r.id)
    }
  }
  useImperativeHandle(ref,()=>({
    undo,redo,focus,fit:()=>fit(),commentMode:()=>activate('comment'),
    exportAs:(format)=>exportBoard(items,format),
    sticky:(text)=>{
      const p = world(middle,cam)
      add([makeItem('sticky',p.x-92,p.y-84,{text})])
    },
    template:(name)=>{
      const p = world(middle,cam)
      const x = items.size ? Math.max(...base.map(r=>r.x+r.w))+80 : p.x
      const list = template(name,{x,y:p.y})
      add(list)
      fit(list)
      select([])
    },
  }))

  function local(e:Pointer<HTMLDivElement> | React.MouseEvent<HTMLDivElement>) {
    // The stage and DOM overlays both use CSS pixels. Konva handles the
    // backing-store scale separately, including on high-DPI displays.
    const r = e.currentTarget.getBoundingClientRect()
    return {x:e.clientX-r.left,y:e.clientY-r.top}
  }
  function objectAt(p:Point) {
    for (let i=base.length-1;i>=0;i--) {
      const r = base[i]
      if (hit(r,p,items,z)) return r
    }
  }
  function handleAt(p:Point) {
    if (!canEdit || !single || editing) return -1
    // Use the closest corner at low zoom. Keep the center of a small
    // label available for moving it even when the corner targets overlap.
    let best=-1, distance=13
    if (single.type!=='connector') distance=Math.min(distance,Math.hypot(single.w,single.h)*z*.4)
    for (const [index,corner] of handles(single,view).entries()) {
      const d=dist(corner,p)*z
      if (d<=distance) { best=index; distance=d }
    }
    return best
  }
  const resizeCursor=(index:number)=>index%2 ? 'nesw-resize' : 'nwse-resize'
  function startPan(pos:Point) {
    // Space may arrive just after pointer-down. Discard any uncommitted
    // object preview and start at the current pointer, without a jump.
    cancel()
    gesture.current = {mode:'pan',camera:cam,start:pos}
  }
  function panTo(g:Extract<Gesture,{mode:'pan'}>,pos:Point) {
    const d = delta(pos,g.start)
    setCam({...g.camera,x:g.camera.x+d.x,y:g.camera.y+d.y})
  }
  function down(e:Pointer<HTMLDivElement>) {
    if (e.button>1) return
    if (e.button===1) e.preventDefault()
    if (editing) finishEdit()
    e.currentTarget.focus({preventScroll:true})
    e.currentTarget.setPointerCapture(e.pointerId)
    const pos = local(e)
    const p = world(pos,cam)
    pointers.current.set(e.pointerId,pos)
    if (pointers.current.size>=2) {
      pointer.clear()
      setSnap(undefined)
      const {distance,mid} = pair(pointers.current)
      gesture.current = {mode:'pinch',camera:cam,start:world(mid,cam),distance}
      preview([])
      setMarquee(undefined)
      return
    }
    if (tool==='pan' || spaceHeld.current || e.button===1) {
      startPan(pos)
      return
    }
    // Clicking away from a text editor should only finish the edit.
    if (editing && locked) {
      activate('select')
      const target=objectAt(p)
      select(target ? [target.id] : [])
      return
    }
    const index = handleAt(p)
    if (index>=0 && single) {
      if (locked) activate('select')
      setHover(resizeCursor(index))
      gesture.current = {mode:'resize',start:p,original:single,index}
      return
    }
    const r = objectAt(p)
    if (tool==='comment') {
      if (r && canComment) { onComment(r.id); select([r.id]); activate('select') }
      return
    }
    if (tool!=='select' && canEdit) {
      const from=tool==='connector' ? connectorTarget(base,p,z) : undefined
      setSnap(from?.id)
      const item = makeItem(tool,p.x,p.y,from?{from:from.id,fromAngle:attachmentAngle(from,p)}:{})
      gesture.current = {mode:'insert',start:p,item}
      return
    }
    if (!r) {
      if (!e.shiftKey) select([])
      gesture.current = {mode:'select',start:p,keep:e.shiftKey?selected:[]}
      return
    }
    const already = selected.includes(r.id)
    const ids = e.shiftKey ? (already ? selected.filter(id=>id!==r.id) : [...selected,r.id]) : already ? selected : [r.id]
    select(ids)
    if (canEdit && ids.includes(r.id)) {
      gesture.current = {mode:'move',start:p,original:pick(frameContents(ids,items,textCenter),items)}
    }
  }

  function draft(g:Gesture,p:Point,final=false): Item[] {
    const d = delta(p,g.start)
    const dragged = dist(p,g.start)*z>3
    switch (g.mode) {
      case 'move':
        return dragged ? g.original.map(r=>({...r,x:r.x+d.x,y:r.y+d.y})) : []
      case 'resize': {
        const r = g.original
        if (r.type==='connector') {
          const [a,b] = line(r,items)
          const target=connectorTarget(base,p,z,g.index===0 ? r.to : r.from)
          const angle=attachmentAngle(target,p)
          if (g.index===0) return [{...r,x:p.x,y:p.y,w:b.x-p.x,h:b.y-p.y,from:target?.id,fromAngle:angle}]
          return [{...r,x:a.x,y:a.y,w:p.x-a.x,h:p.y-a.y,to:target?.id,toAngle:angle}]
        }
        // Preserve the grab offset and keep the opposite corner fixed.
        const left=g.index===0 || g.index===3, top=g.index<2
        const w=Math.max(Math.min(32,r.w),r.w+(left?-d.x:d.x))
        let h=Math.max(Math.min(28,r.h),r.h+(top?-d.y:d.y))
        if (r.type==='text') h=Math.max(h,fitText({...r,w,autoWidth:false}).h)
        return [{...r,w,h,x:left?r.x+(r.w-w):r.x,y:top?r.y+(r.h-h):r.y}]
      }
      case 'insert': {
        const r = g.item
        // The first few pixels could still be a click. Only create the
        // centered, default-sized object on release, never as a preview.
        if (!dragged && !final) return []
        if (r.type==='connector') {
          const target=dragged ? connectorTarget(base,p,z,r.from) : undefined
          return [{...r,w:dragged?d.x:160,h:dragged?d.y:0,to:target?.id,toAngle:attachmentAngle(target,p)}]
        }
        if (!dragged) {
          if (r.type==='text') {
            const label = {...r,autoWidth:true}
            return [{...label,...fitText(label)}]
          }
          const [w,h] = sizes[r.type]
          return [{...r,x:g.start.x-w/2,y:g.start.y-h/2}]
        }
        // Follow the pointer in either direction. Apply minimum usable
        // dimensions on release, keeping the pressed corner anchored.
        const w=Math.max(Math.abs(d.x),final ? 40 : 1/z)
        const h=Math.max(Math.abs(d.y),final ? 34 : 1/z)
        const shape = {...r,x:g.start.x-(d.x<0?w:0),y:g.start.y-(d.y<0?h:0),w,h}
        return [r.type==='text' ? {...shape,autoWidth:false} : shape]
      }
      default:return []
    }
  }

  function move(e:Pointer<HTMLDivElement>) {
    const pos = local(e)
    const p = world(pos,cam)
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId,pos)
    const g = gesture.current
    const changes = g && (g.mode==='move' || g.mode==='resize' || g.mode==='insert') ? draft(g,p) : []
    pointer.move(p,changes,items)
    if (!g) {
      if (spaceHeld.current) return
      const idx = handleAt(p)
      if (idx>=0) {
        setSnap(undefined)
        setHover(resizeCursor(idx))
        return
      }
      if (tool==='connector') {
        setHover('')
        setSnap(connectorTarget(base,p,z)?.id)
        return
      }
      setHover(objectAt(p) ? 'move' : '')
    } else if (g.mode==='pan') {
      panTo(g,pos)
    } else if (g.mode==='pinch') {
      if (pointers.current.size>=2) {
        const {mid,distance} = pair(pointers.current)
        setCam(at(g.start,mid,limit(g.camera.zoom*distance/g.distance)))
      }
    } else if (g.mode==='select') {
      setMarquee(box(g.start,p))
    } else preview(changes)
  }

  function cancel() {
    pointer.clear()
    gesture.current=null
    setSnap(undefined)
    preview([])
    setMarquee(undefined)
  }
  function up(e:Pointer<HTMLDivElement>) {
    pointers.current.delete(e.pointerId)
    const g = gesture.current
    if (!g) return
    cancel()
    if (g.mode==='pan') return panTo(g,local(e))
    const p = world(local(e),cam)
    if (g.mode==='select' && dist(g.start,p)*z>3) {
      const b = box(g.start,p)
      select([...new Set([...g.keep,...base.filter(r=>overlaps(b,bounds(r,items))).map(r=>r.id)])])
    }
    if (!canEdit) return
    // Wait until release to distinguish a click from a connector drag.
    // Empty space inside a frame remains available for repeat placement.
    if (g.mode==='insert' && locked && dist(g.start,p)*z<=3) {
      const target=objectAt(g.start)
      if (target && !(target.type==='frame' && contains(target,g.start,-6/z))) {
        activate('select')
        select([target.id])
        return
      }
    }
    const changes = draft(g,p,true)
    if (g.mode==='insert') {
      add(changes,locked)
      if (['sticky','text'].includes(g.item.type)) beginEdit(changes[0])
    } else if (g.mode==='move') {
      commit(()=>changes.forEach(({id,x,y},i)=>change(id,{x,y},g.original[i])))
    } else if (g.mode==='resize' && dist(g.start,p)*z>1) {
      const {id,x,y,w,h,from,to,fromAngle,toAngle,type} = changes[0]
      const patch = type==='connector' ? {x,y,w,h,from,to,fromAngle,toAngle} : type==='text'
        ? {x,y,w,h,autoWidth:false} : {x,y,w,h}
      commit(()=>change(id,patch,g.original))
    }
  }

  useEffect(()=>{
    function shortcut(t:Tool) {
      if (!allowed(t)) return
      activate(t)
      setKeyboardTool(true)
      surface.current?.focus({preventScroll:true})
    }
    function key(e:KeyboardEvent) {
      const node = e.target as HTMLElement
      if (node.closest('input, textarea, [contenteditable], select') || document.querySelector('[role=dialog]')) return
      const k = e.key.toLowerCase()
      if ((k==='enter' || k===' ') && node.closest('button, a')) return
      if (e.metaKey || e.ctrlKey) {
        if (k==='z') e.shiftKey?redo():undo()
        else if (k==='y') redo()
        else if (k==='a') select([...items.keys()])
        else if (k==='d') { copy(); paste() }
        else if (k==='c' && selected.length) copy()
        else if (k==='x' && canEdit && selected.length) { copy(); remove() }
        else if (k==='v' && canEdit && clipboard.current.length) paste()
        else return
      } else if (k==='escape') {
        cancel()
        shortcut('select')
        select([])
      } else if (k===' ') {
        // Pointer events can arrive before React renders the hand cursor.
        if (!spaceHeld.current) {
          spaceHeld.current=true
          setSpace(true)
          setHover('')
          setSnap(undefined)
          const [pos]=pointers.current.values()
          if (pointers.current.size===1 && gesture.current?.mode!=='pan' && gesture.current?.mode!=='pinch')
            startPan(pos)
        }
      } else if (k==='enter' && single) beginEdit(single)
      else if (k==='0') fit()
      else if ((k==='delete'||k==='backspace') && canEdit) remove()
      else {
        const tool = tools.find(([, , ,shortcut])=>shortcut.toLowerCase()===k)
        if (!tool) return
        shortcut(tool[0])
      }
      e.preventDefault()
    }
    function release(e:KeyboardEvent) {
      if (e.key===' ') { spaceHeld.current=false; setSpace(false) }
    }
    function blur() { spaceHeld.current=false; setSpace(false); pointers.current.clear(); cancel() }
    window.addEventListener('keydown',key)
    window.addEventListener('keyup',release)
    window.addEventListener('blur',blur)
    return ()=>{
      window.removeEventListener('keydown',key)
      window.removeEventListener('keyup',release)
      window.removeEventListener('blur',blur)
    }
  })

  function style(ids:string[],patch:Partial<Item>) {
    commit(()=>ids.forEach(id=>{
      const r = items.get(id)
      change(id,r?.type==='text' && patch.fontSize
        ? {...patch,autoWidth:!!r.autoWidth,...fitText({...r,...patch})} : patch)
    }))
  }
  const pitch = 24*z*Math.pow(2,Math.ceil(Math.log2(13/(24*z))))
  const cursor = gesture.current?.mode==='pan' ? 'grabbing' : tool==='pan'||space ? 'grab' : single && hover.endsWith('-resize') ? hover
    : tool==='text' ? 'text' : tool!=='select' ? 'crosshair' : hover || 'default'
  const screenBox = (r:Box)=>({left:cam.x+z*r.x,top:cam.y+z*r.y,width:z*r.w,height:z*r.h})
  const wire = ghosts.length===1 && ghosts[0].type==='connector' && gesture.current?.mode!=='move'
    ? ghosts[0] : undefined
  const targets = wire ? [wire.from,wire.to] : [snap]
  const highlighted = editing ? undefined : framePreview(active,ghosts,gesture.current?.mode==='move',view)
  // Selected frames already have a border and resize handles.
  if (highlighted) for (const r of active) if (r.type==='frame') highlighted.delete(r.id)
  const actionColors = first && ['text','connector'].includes(first.type)?inks:fills

  return <div className="mc-root" ref={host} style={{backgroundSize:pitch+'px '+pitch+'px',backgroundPosition:cam.x+'px '+cam.y+'px'}}
    onClickCapture={e=>{
      // Mouse actions return shortcuts to the board. Tab users keep focus
      // on their button so Enter and Space still have their native behavior.
      if (e.detail && (e.target as Element).closest('.mc-float button'))
        surface.current?.focus({preventScroll:true})
    }}>
    <div className="mc-input" ref={surface} tabIndex={0} role="application" aria-label="Whiteboard" style={{cursor}}
      onPointerDown={down} onPointerMove={move} onPointerUp={up}
      onPointerCancel={e=>{pointers.current.delete(e.pointerId);cancel()}}
      onLostPointerCapture={e=>{if (pointers.current.delete(e.pointerId)) cancel()}}
      onPointerLeave={()=>{setSnap(undefined);pointer.clear(true)}}
      onDoubleClick={e=>{
        const p = world(local(e),cam)
        if (tool==='select' && !spaceHeld.current) beginEdit(objectAt(p))
      }}>
      <Stage width={size.x} height={size.y} listening={false}>
        <Layer listening={false}>
          <Shape perfectDrawEnabled={false} listening={false}
            sceneFunc={ctx=>{
              render(ctx._context,cam,size,scene,view,textItem?.id,highlighted)
              // This changes after a draw, not when sync merely reports a connected socket.
              const el = host.current
              if (el && el.dataset.renderedObjects !== String(items.size)) {
                el.dataset.renderedObjects = String(items.size)
                performance.mark('mirro:rendered:' + items.size)
              }
            }}/>
        </Layer>
      </Stage>
    </div>

    {!!preserved.length && <svg className="mc-preserved" width="100%" height="100%" aria-hidden="true">
      {preserved.map(id=>{
        const r=view.get(id)
        if (!r) return null
        if (r.type==='connector') {
          const [a,b]=line(r,view).map(p=>screen(p,cam))
          return <line key={id} data-preserved={id} x1={a.x} y1={a.y} x2={b.x} y2={b.y} strokeWidth={6} opacity={.5}/>
        }
        const {left,top,width,height}=screenBox(r)
        return r.type==='ellipse'
          ? <ellipse key={id} data-preserved={id} cx={left+width/2} cy={top+height/2} rx={width/2+4} ry={height/2+4}/>
          : <rect key={id} data-preserved={id} x={left-4} y={top-4} width={width+8} height={height+8} rx={6}/>
      })}
    </svg>}
    {targets.map(id=>{
      const r=id && view.get(id)
      if (!r) return null
      return <div key={id} className="mc-snap" data-target={id}
        style={{...screenBox(connectorShape(r)),borderRadius:r.type==='ellipse'?'50%':r.type==='rect'?9*z:4*z}}/>
    })}
    {active.map(r=>r.id===editing && r.type!=='text' ? null :
      <div className="mc-outline" data-object-id={r.id} key={r.id} style={screenBox(bounds(r,view))}/>)}
    {marquee && <div className="mc-marquee" style={screenBox(marquee)}/>}
    {Object.entries(comments).map(([id,count])=>{
      const r = view.get(id)
      if (!r || count<1) return null
      const p = screen(commentAnchor(r,view),cam)
      const nearHandle = single?.id===id && canEdit && !editing && handles(single,view).some(q=>dist(screen(q,cam),p)<16)
      return <button className="mc-pin" data-near-handle={nearHandle || undefined} key={id} title="Open comments"
        aria-label={'Open comments ('+count+')'} style={{left:p.x-2,top:p.y-28}}
        onClick={()=>{activate('select');select([id]);onComment(id)}}>{count>99?'99+':count}</button>
    })}
    {single && canEdit && !editing && handles(single,view).map((p,i)=>{
      const {x,y} = screen(p,cam)
      return <div key={i} className="mc-handle" style={{left:x,top:y}}/>
    })}
    <PeerCursors awareness={awareness} cam={cam}/>
    {textItem && <TextEdit key={textItem.id} store={store} item={textItem} cam={cam} finish={finishEdit}
      exitDrawing={()=>activate('select')} undo={undo} redo={redo}/>}

    <div className="mc-tools mc-float" role="toolbar" aria-label="Drawing tools"
      data-shortcut={keyboardTool || undefined}
      onPointerMove={()=>setKeyboardTool(false)} onPointerDown={()=>setKeyboardTool(false)}>
      {tools.filter(([id])=>allowed(id)).map(([id,Icon,label,key])=>
        <button type="button" key={id} aria-label={label} data-tool={id} aria-pressed={tool===id}
          data-tip={label+'  ·  '+key} onClick={()=>activate(id)}>
          <Icon size={20} strokeWidth={1.85} fill={tool===id && id==='select' ? accent : 'none'}/>
        </button>)}
      {canEdit && <button type="button" aria-label="Keep drawing tool active" aria-pressed={locked}
        data-tip={locked ? 'Stop repeating · Esc' : 'Repeat drawing on empty space'}
        onClick={()=>locked ? activate('select') : setLocked(true)}>
        {locked ? <Lock size={17}/> : <LockOpen size={17}/>}
      </button>}
    </div>

    {active.length>0 && !editing && !ghosts.length && !marquee && (canEdit || canComment) &&
      <SelectionToolbar area={screenBox(extent(active,view))} viewport={size} hasPin={active.some(r=>!!comments[r.id])}>
      {canEdit && <>
        {actionColors.map(color=><button className="mc-swatch" key={color} aria-label={'Set color '+color}
          onClick={()=>style(selected,{color})}><span style={{backgroundColor:color}} className={fill(first)===color?'mc-chosen':''}/></button>)}
        <i/>
        {single && single.type!=='connector' && <>
          <button title="Edit text (Enter)" aria-label="Edit text" onClick={()=>beginEdit(single)}><Pencil size={16}/></button>
          <select value={single.type==='sticky' && !single.fontSize ? 'auto' : preferredSize(single)}
            aria-label="Font size" onChange={e=>style(selected,{fontSize:e.target.value==='auto' ? undefined : Number(e.target.value)})}>
            {single.type==='sticky' && <option value="auto">Auto{!single.fontSize && ' ('+textLayout(single).size+')'}</option>}
            {[12,14,17,20,24,32,40,56].map(n=><option key={n}>{n}</option>)}
          </select>
        </>}
        <button title="Duplicate (Ctrl+D)" aria-label="Duplicate" onClick={()=>{copy();paste()}}><Copy/></button>
        <button title="Delete" aria-label="Delete" onClick={remove}><Trash2/></button>
      </>}
      {single && canComment && <button title="Comment on object" aria-label="Comment on object" onClick={()=>onComment(single.id)}><MessageCircle/></button>}
    </SelectionToolbar>}

    {canEdit && <div className="mc-history mc-float">
      <button title="Undo (Ctrl+Z)" aria-label="Undo" disabled={!history.status.undo} onClick={undo}><Undo2/></button>
      <button title="Redo (Ctrl+Shift+Z)" aria-label="Redo" disabled={!history.status.redo} onClick={redo}><Redo2/></button>
    </div>}
    <div className="mc-zoom mc-float">
      <button title="Zoom out" aria-label="Zoom out" onClick={()=>zoomTo(z/1.2)}><Minus/></button>
      <button title="Reset zoom" aria-label="Reset zoom" onClick={()=>zoomTo(1)}>{Math.round(z*100)}%</button>
      <button title="Zoom in" aria-label="Zoom in" onClick={()=>zoomTo(z*1.2)}><Plus/></button>
      <i/>
      <button title="Fit to content (0)" aria-label="Fit to content" onClick={()=>fit()}><Maximize/></button>
    </div>
    {tool==='comment' ? <div className="mc-tip">Select an object to comment</div> :
      hint && !items.size && !ghosts.length && canEdit && <div className="mc-tip">Press <kbd>N</kbd> to add your first sticky note</div>}
  </div>
})
export default Canvas
