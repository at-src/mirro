import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import * as Y from 'yjs'
import type { Awareness } from 'y-protocols/awareness'
import { plainText, replaceText, textLimit } from './model'
import type { Camera, Item, Items, Store } from './model'
import { fill, font, fontSize } from './render'

export function useItems(store:Store) {
  const [items,setItems] = useState<Items>(() => new Map())
  useLayoutEffect(() => {
    const map:Items = new Map()
    const refresh = (id:string) => {
      const value = store.get(id)
      if (value instanceof Y.Map) map.set(id,{...value.toJSON(),id} as Item)
      else map.delete(id)
    }
    store.forEach((_,id) => refresh(id))
    setItems(new Map(map))
    const changed = (events:Y.YEvent<Y.AbstractType<any>>[]) => {
      const ids = new Set<string>()
      for (const e of events) {
        if (e.target === store && e instanceof Y.YMapEvent) e.keysChanged.forEach(k => ids.add(k))
        else if (typeof e.path[0] === 'string') ids.add(e.path[0])
      }
      ids.forEach(refresh)
      setItems(new Map(map))
    }
    store.observeDeep(changed)
    return () => store.unobserveDeep(changed)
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

export function PeerCursors({ awareness, cam }:{awareness:Awareness; cam:Camera}) {
  const [peers, setPeers] = useState(() => Array.from(awareness.getStates()))
  useEffect(() => {
    function update() { setPeers(Array.from(awareness.getStates())) }
    update()
    awareness.on('change',update)
    return () => { awareness.off('change',update) }
  },[awareness])
  return peers.map(([client,{cursor,user}]) => client !== awareness.clientID && cursor && user && (
    <div key={client} className="mc-peer" style={{color:user.color, transform:'translate('+(cam.x+cursor.x*cam.zoom)+'px,'+(cam.y+cursor.y*cam.zoom)+'px)'}}>
      <svg width="20" height="24" viewBox="0 0 20 24"><path fill="currentColor" stroke="#fff" strokeWidth="1.5" d="M1 2L18 14L10 15L6 22Z"/></svg>
      <span style={{backgroundColor:user.color}}>{String(user.name).slice(0,48)}</span>
    </div>
  ))
}

// Keep the browser selection stable when another writer inserts before it.
export function TextEdit({store,item,cam,finish,undo,redo}:{
  store:Store; item:Item; cam:Camera; finish:()=>void; undo:()=>void; redo:()=>void
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const obj = store.get(item.id)
  const text = obj?.get('text')
  useLayoutEffect(() => {
    const field = ref.current!
    field.focus()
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
  const size = Math.max(12,fontSize(item)*zoom)
  return <textarea ref={ref} className="mc-editor" aria-label="Edit text" defaultValue={item.text} maxLength={textLimit}
    style={{
      left:x + item.x*zoom, top:y + (item.y - (frame ? 28 : 0))*zoom,
      width:Math.max(100,item.w*zoom),height:Math.max(40,frame ? 34 : item.h*zoom),
      textAlign:frame || item.type === 'text' ? 'left' : 'center',
      fontFamily:font,fontSize:size,background:item.type === 'sticky'?fill(item):'#fff',
    }}
    onChange={e=>{
      const next = plainText(e.currentTarget.value)
      if (next !== e.currentTarget.value) e.currentTarget.value = next
      store.doc?.transact(() => {
        if (text instanceof Y.Text) replaceText(text,next)
        else obj?.set('text',new Y.Text(next))
      })
    }}
    onKeyDown={e=>{
      e.stopPropagation()
      if (e.key === 'Escape' || (e.key === 'Enter' && (!e.shiftKey || frame))) {
        e.preventDefault()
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
