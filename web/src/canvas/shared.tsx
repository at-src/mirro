import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as Y from 'yjs'
import type { Awareness } from 'y-protocols/awareness'
import { extent, line, plainText, replaceText, sizes, textLimit } from './model'
import type { Box, Camera, Item, Items, Kind, Point, Store } from './model'
import { fill, ink } from './render'
import { fitSummary, fitText, font, textLayout } from './labels'

export function useItems(store:Store) {
  const [items,setItems] = useState<Items>(() => new Map())
  useLayoutEffect(() => {
    const map:Items = new Map()
    const framedText = new Set<string>()
    // Unrelated edits reuse the same body object, so they need no rewrap.
    let heights = new WeakMap<Item,number>()
    function publish() {
      const view = new Map(map)
      for (const id of framedText) fitSummary(view,map.get(id)!,heights)
      setItems(view)
    }
    const refresh = (id:string) => {
      framedText.delete(id)
      const value = store.get(id)
      if (!(value instanceof Y.Map)) { map.delete(id); return }
      const item = {...value.toJSON(),id} as Item
      if (item.type==='text' && item.frameId) framedText.add(id)
      // Older click-created labels used a fixed 248x56 box. Fit those in the
      // view without writing into a shared document merely by opening it.
      if (item.type==='text' && (item.autoWidth || (item.autoWidth===undefined && item.stackOrder!==undefined &&
          item.w===sizes.text[0] && item.h===sizes.text[1]))) {
        item.autoWidth=true
        Object.assign(item,fitText(item))
      }
      map.set(id,item)
    }
    store.forEach((_,id) => refresh(id))
    publish()
    const fontsReady = () => {
      heights = new WeakMap()
      if (framedText.size) publish()
    }
    document.fonts.addEventListener('loadingdone',fontsReady)
    const changed = (events:Y.YEvent<Y.AbstractType<any>>[]) => {
      const ids = new Set<string>()
      for (const e of events) {
        if (e.target === store && e instanceof Y.YMapEvent) e.keysChanged.forEach(k => ids.add(k))
        else if (typeof e.path[0] === 'string') ids.add(e.path[0])
      }
      ids.forEach(refresh)
      publish()
    }
    store.observeDeep(changed)
    return () => {
      store.unobserveDeep(changed)
      document.fonts.removeEventListener('loadingdone',fontsReady)
    }
  },[store])
  return items
}

export function useHistory(store:Store) {
  const ref = useRef<Y.UndoManager|null>(null)
  const [status,setStatus] = useState({undo:false,redo:false})
  useEffect(() => {
    const um = new Y.UndoManager(store,{trackedOrigins:new Set([null]),captureTimeout:650})
    ref.current = um
    function sync() { setStatus({undo:um.canUndo(),redo:um.canRedo()}) }
    sync()
    um.on('stack-item-added',sync)
    um.on('stack-item-popped',sync)
    return () => { um.destroy(); ref.current = null }
  },[store])
  return { ref, status }
}

type Preview = Box & { type:Kind }

function geometry(drafts:Item[],items:Items):Preview[] {
  // Keep large frame and group drags in a single small presence packet.
  if (drafts.length>12) return [{type:'frame',...extent(drafts,items)}]
  return drafts.map(r=>{
    if (r.type==='connector') {
      const [a,b]=line(r,items)
      return {type:r.type,x:a.x,y:a.y,w:b.x-a.x,h:b.y-a.y}
    }
    return {type:r.type,x:r.x,y:r.y,w:r.w,h:r.h}
  })
}

export function usePointerPresence(awareness:Awareness,online:boolean) {
  const pointer=useMemo(()=>{
    let connected=false, last=0, timer:number|undefined, refresh:number|undefined
    let latest:{cursor:Point;drafts:Item[];items:Items}|undefined
    function stopTimers() {
      window.clearTimeout(timer)
      window.clearTimeout(refresh)
      timer=refresh=undefined
    }
    function flush() {
      stopTimers()
      if (!connected || !latest) return
      const state=awareness.getLocalState()
      if (!state) return
      const {cursor,drafts,items}=latest
      last=performance.now()
      awareness.setLocalState({...state,cursor,preview:drafts.length ? geometry(drafts,items) : undefined})
      // A viewer reconnecting mid-drag may already know the last awareness
      // clock and discard its replay. Renew only a held, stationary preview.
      if (drafts.length) refresh=window.setTimeout(flush,1000)
      else latest=undefined
    }
    function move(cursor:Point,drafts:Item[],items:Items) {
      const starting=drafts.length && !latest?.drafts.length
      latest={cursor,drafts,items}
      if (!connected) return
      // A queued cursor update must not swallow the first frame of a drag.
      if (starting) return flush()
      if (timer!==undefined) return
      const wait=45-(performance.now()-last)
      if (wait<=0) flush()
      else timer=window.setTimeout(flush,wait)
    }
    function clear(leave=false) {
      stopTimers()
      const state=awareness.getLocalState()
      const cursor=leave ? null : latest?.cursor ?? state?.cursor
      latest=undefined
      if (state && (state.preview || cursor!==state.cursor))
        awareness.setLocalState({...state,cursor,preview:undefined})
    }
    function connect(value:boolean) {
      connected=value
      if (connected) return flush()
      stopTimers()
      // Keep the local gesture until release/cancellation, but ensure
      // y-websocket cannot announce a stale draft on its next handshake.
      const state=awareness.getLocalState()
      if (state?.cursor || state?.preview)
        awareness.setLocalState({...state,cursor:null,preview:undefined})
    }
    return {move,clear,connect}
  },[awareness])
  useLayoutEffect(()=>{
    pointer.connect(online)
    return ()=>pointer.connect(false)
  },[pointer,online])
  return pointer
}

function PeerPreview({shapes,cam,color}:{shapes:Preview[];cam:Camera;color:string}) {
  const z=cam.zoom
  return <svg className="mc-preview" aria-hidden="true" width="100%" height="100%"
    fill={color} fillOpacity=".16" stroke={color} strokeWidth="2" strokeDasharray="6 4">
    {shapes.map((r,i)=>{
      const x=cam.x+r.x*z,y=cam.y+r.y*z,w=r.w*z,h=r.h*z
      if (r.type==='ellipse') return <ellipse key={i} cx={x+w/2} cy={y+h/2} rx={w/2} ry={h/2}/>
      if (r.type==='connector') return <line key={i} x1={x} y1={y} x2={x+w} y2={y+h}/>
      return <rect key={i} x={x} y={y} width={w} height={h} rx={z*(r.type==='rect'?9:4)}/>
    })}
  </svg>
}

export function PeerCursors({ awareness, cam }:{awareness:Awareness; cam:Camera}) {
  const [peers, setPeers] = useState(() => Array.from(awareness.getStates()))
  useEffect(() => {
    function update() { setPeers(Array.from(awareness.getStates())) }
    update()
    awareness.on('change',update)
    return () => { awareness.off('change',update) }
  },[awareness])
  return peers.map(([client,{cursor,user,preview}]) => client !== awareness.clientID && cursor && user && (
    <Fragment key={client}>
    {preview?.length>0 && <PeerPreview shapes={preview} cam={cam} color={user.color || '#6545ed'}/>}
    <div className="mc-peer" style={{color:user.color, transform:'translate('+(cam.x+cursor.x*cam.zoom)+'px,'+(cam.y+cursor.y*cam.zoom)+'px)'}}>
      <svg width="20" height="24" viewBox="0 0 20 24"><path fill="currentColor" stroke="#fff" strokeWidth="1.5" d="M1 2L18 14L10 15L6 22Z"/></svg>
      <span style={{backgroundColor:user.color}}>{String(user.name).slice(0,48)}</span>
    </div>
    </Fragment>
  ))
}

// Keep the browser selection stable when another writer inserts before it.
export function TextEdit({store,item,cam,finish,exitDrawing,undo,redo}:{
  store:Store; item:Item; cam:Camera; finish:()=>void; exitDrawing:()=>void; undo:()=>void; redo:()=>void
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const obj = store.get(item.id)
  const text = obj?.get('text')
  useLayoutEffect(() => {
    const field = ref.current!
    field.focus({preventScroll:true})
    field.select()
    if (!(text instanceof Y.Text)) return
    const update = (e:Y.YTextEvent) => {
      if (text.toString() === field.value) return
      const adjust = (at:number) => {
        let pos = 0, result = at
        for (const d of e.delta) {
          if (d.retain) pos += d.retain
          if (d.delete) {
            result -= Math.max(0,Math.min(at-pos,d.delete))
            pos += d.delete
          }
          if (typeof d.insert === 'string' && pos < at) result += d.insert.length
        }
        return result
      }
      const a = adjust(field.selectionStart), b = adjust(field.selectionEnd)
      field.value = text.toString()
      field.setSelectionRange(a,b)
    }
    text.observe(update)
    return () => text.unobserve(update)
  },[text])
  const {x,y,zoom} = cam
  const frame = item.type === 'frame'
  const {left,inset,width,step,top,size,lines} = textLayout(item)
  const height = frame ? Math.ceil(step) : item.type==='ellipse'
    ? Math.ceil(lines.length*step) : Math.max(Math.ceil(step),item.h-top)
  return <textarea ref={ref} className="mc-editor" aria-label="Edit text" defaultValue={item.text} maxLength={textLimit}
    style={{
      left:x+(item.x+inset)*zoom, top:y+(item.y+top)*zoom,
      width,height,
      transform:'scale('+zoom+')', textAlign:left?'left':'center',
      fontFamily:font,fontSize:size,lineHeight:step+'px',
      color:item.type==='text'?fill(item):ink,
    }}
    onChange={e=>{
      const next = plainText(e.currentTarget.value)
      if (next !== e.currentTarget.value) e.currentTarget.value = next
      store.doc?.transact(() => {
        if (text instanceof Y.Text) replaceText(text,next)
        else obj?.set('text',new Y.Text(next))
        if (obj && item.type==='text') {
          const {w,h} = fitText({...item,text:next})
          if (item.autoWidth && !obj.has('autoWidth')) obj.set('autoWidth',true)
          if (item.autoWidth && w!==obj.get('w')) obj.set('w',w)
          if (h!==obj.get('h')) obj.set('h',h)
        }
      })
    }}
    onKeyDown={e=>{
      e.stopPropagation()
      if (e.key === 'Escape' || (e.key === 'Enter' && (!e.shiftKey || frame))) {
        e.preventDefault()
        if (e.key==='Escape') exitDrawing()
        finish()
      }
      if ((e.metaKey || e.ctrlKey) && ['z','y'].includes(e.key.toLowerCase())) {
        e.preventDefault()
        if (e.shiftKey || e.key === 'y') redo()
        else undo()
      }
    }}
    onBlur={finish}/>
}
