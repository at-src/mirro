import { createRoot } from 'react-dom/client'
import { createRef } from 'react'
import * as Y from 'yjs'
import { Awareness } from 'y-protocols/awareness'
import Canvas, { type CanvasHandle } from '..'
import { insert, makeItem } from '../model'

const doc = new Y.Doc()
const awareness = new Awareness(doc)
const ref = createRef<CanvasHandle>()
const store = doc.getMap<Y.Map<unknown>>('objects')
Object.assign(window,{
  board:() => Object.values(store.toJSON()),
  canvas:ref,
  remoteMove:(id:string) => doc.transact(()=>store.get(id)!.set('x',173),'remote'),
  remoteInsert:() => doc.transact(()=>insert(store,makeItem('rect',300,200,{id:'z-existing'})),'remote'),
})
createRoot(document.getElementById('root')!).render(
  <Canvas ref={ref} doc={doc} awareness={awareness}
    canEdit canComment onComment={()=>{}} onSelect={()=>{}} comments={{}}/>,
)
