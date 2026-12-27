import { createRoot } from 'react-dom/client'
import { createRef } from 'react'
import '@fontsource-variable/inter'
import '../../style.css'
import * as Y from 'yjs'
import { Awareness } from 'y-protocols/awareness'
import Canvas, { type CanvasHandle } from '..'
import { insert, makeItem } from '../model'

const doc = new Y.Doc()
const awareness = new Awareness(doc)
const ref = createRef<CanvasHandle>()
const store = doc.getMap<Y.Map<unknown>>('objects')
const root = createRoot(document.getElementById('root')!)
function render(comments:Record<string,number>) {
  root.render(<Canvas ref={ref} doc={doc} awareness={awareness}
    canEdit canComment onComment={()=>{}} onSelect={()=>{}} comments={comments}/>)
}
Object.assign(window,{
  showComments:render,
  oldLabels:() => doc.transact(()=>{
    insert(store,makeItem('text',440,240,{text:'Hi',stackOrder:1}))
    insert(store,makeItem('text',440,340,{text:'Hi',stackOrder:2,w:300,autoWidth:false}))
  },'remote'),
  board:() => Object.values(store.toJSON()),
  canvas:ref,
  remoteMove:(id:string) => doc.transact(()=>store.get(id)!.set('x',173),'remote'),
  remoteInsert:() => doc.transact(()=>insert(store,makeItem('rect',300,200,{id:'z-existing'})),'remote'),
})
render({})
