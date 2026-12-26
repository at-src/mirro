// Usage from web/: node tests/benchmark.mjs. Creates a real evaluation board.
import { chromium } from '@playwright/test'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import {readFile,writeFile} from 'node:fs/promises'

const base = process.env.BASE_URL || 'http://127.0.0.1:4173'
const seed = process.env.SEED_URL || base
const count = 2000
const concurrency = 6
const size = {width:1440,height:900}
const timed = []
const errors = []

async function api(path, options={}) {
  const res = await fetch(seed+'/api'+path, options)
  if (!res.ok) {
    await res.body?.cancel()
    throw Object.assign(new Error(path+' returned HTTP '+res.status), {status:res.status})
  }
  return res.json()
}
function object(i) {
  const type = ['sticky','rect','text','ellipse','connector','frame'][i%6]
  return {type, x:(i%50)*195, y:Math.floor(i/50)*170, w:160,
    h:type==='connector'?65:114, text:'Idea '+(i+1)}
}
async function prepare() {
  const temporary = process.env.SEED_FILE
  if(temporary && !process.env.SEED_ONLY){
    const data=JSON.parse(await readFile(temporary,'utf8'))
    return data
  }
  if (process.env.BOARD_ID && process.env.OWNER_TOKEN) {
    return {board_id:process.env.BOARD_ID,owner_token:process.env.OWNER_TOKEN}
  }
  const session=await api('/eval/session',{method:'POST'})
  const path='/boards/'+session.board_id+'/objects'
  const headers={'Content-Type':'application/json',Authorization:'Bearer '+session.owner_token}
  console.log('Creating '+count+' objects with '+concurrency+' concurrent writers on '+seed)
  const expected=Array.from({length:count},(_,i)=>({id:randomUUID(),...object(i)}))
  let completed=0, resets=0, conflicts=0
  const start=performance.now()
  await Promise.all(Array.from({length:concurrency},async (_,worker)=>{
    for(let i=worker;i<count;i+=concurrency) {
      // A lost response may follow a commit. Retry once with the same ID.
      // Only a retry can conflict, and the final read must match every field.
      const options={headers,method:'POST',body:JSON.stringify(expected[i])}
      try {
        await api(path,options)
      } catch(error) {
        if(error.cause?.code!=='ECONNRESET' || process.env.STRICT_TRANSPORT==='1') throw error
        resets++
        try {
          await api(path,options)
        } catch(retry) {
          if(retry.status!==409) throw retry
          conflicts++
        }
      }
      if(++completed%200===0) console.log(completed,Math.round(performance.now()-start)+' ms')
    }
  }))
  const {objects}=await api(path,{headers})
  const byId=new Map(objects.map(o=>[o.id,o]))
  if(objects.length!==count || byId.size!==count) throw Error('Expected 2000 distinct objects')
  for(const item of expected) {
    const saved=byId.get(item.id)
    if(!saved || Object.keys(item).some(key=>saved[key]!==item[key])) throw Error('Seed mismatch for '+item.id)
  }
  console.log('Verified all seed fields', {resets, conflicts})
  if(temporary && process.env.SEED_ONLY){
    await writeFile(temporary,JSON.stringify({board_id:session.board_id,owner_token:session.owner_token}),{flag:'wx',mode:0o600})
    process.exit(0)
  }
  return session
}

const session=await prepare()
for(let i=0;i<120;i++) {
  try {if((await fetch(base)).ok)break}catch{}
  await sleep(2000)
}
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH})
console.log({at:new Date().toISOString(),base,cpu:os.cpus()[0]?.model,cores:os.cpus().length,
  platform:os.platform()+' '+os.release(),GB:Math.round(os.totalmem()/2**30),browser:browser.version(),size})

async function trial(){
  const context=await browser.newContext({viewport:size})
  const page=await context.newPage()
  try {
    page.on('pageerror',e=>errors.push(e.name))
    // Timestamp inside the page. Waiting for Playwright's next visibility poll
    // before starting the frame clock would fold automation latency into paint.
    await page.addInitScript(count=>{
      window.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args)
          performance.mark('socket-start')
          this.addEventListener('open',()=>performance.mark('socket-open'),{once:true})
          this.addEventListener('message',()=>performance.mark('socket-data'),{once:true})
        }
      }
      const marks=new PerformanceObserver(entries=>{
        if(!entries.getEntriesByName('mirro:rendered:'+count).length)return
        marks.disconnect()
        requestAnimationFrame(()=>requestAnimationFrame(()=>performance.mark('mirro:painted')))
      })
      marks.observe({type:'mark'})
    },count)
    await page.goto(base+'/board/'+session.board_id+'#token='+session.owner_token,{waitUntil:'commit'})
    await page.locator('[data-rendered-objects="'+count+'"]').waitFor({timeout:20000})
    await page.waitForFunction(()=>performance.getEntriesByName('mirro:painted').length>0)
    const loading=await page.evaluate(count=>{
      const mark=performance.getEntriesByName('mirro:rendered:'+count)[0]
      const painted=performance.getEntriesByName('mirro:painted')[0]
      const resources=performance.getEntriesByType('resource')
      const done=pattern=>Math.round(Math.max(0,...resources.filter(r=>pattern.test(new URL(r.name).pathname)).map(r=>r.responseEnd)))
      const time=name=>Math.round(performance.getEntriesByName(name)[0]?.startTime||0)
      return {drawMs:Math.round(mark.startTime),afterPaintMs:Math.round(painted.startTime),
        socketStart:time('socket-start'),socketOpen:time('socket-open'),firstMessage:time('socket-data'),
        htmlMs:Math.round(performance.getEntriesByType('navigation')[0].responseEnd),
        editorMs:done(/\/assets\/Editor-.*\.js$/), authMs:done(/\/api\/me$/), stateMs:done(/\/state$/)}
    },count)

    await page.locator('[data-tool=pan]').click()
    await page.mouse.move(720,440)
    await page.mouse.down()
    const panning=await page.evaluate(async()=>{
      const target=document.querySelector('.mc-input')
      const board=document.querySelector('.mc-root')
      const frames=[]
      const nextFrame=()=>new Promise(resolve=>requestAnimationFrame(resolve))
      let time=await nextFrame()
      const start=time
      let cameraUpdates=0
      let last=board.style.backgroundPosition
      while(time-start<3000) {
        const phase=(time-start)*2*Math.PI/1500
        target.dispatchEvent(new PointerEvent('pointermove',{
          bubbles:true,pointerId:1,pointerType:'mouse',buttons:1,
          clientX:720+500*Math.sin(phase),clientY:440+260*Math.sin(2*phase),
        }))
        const prev=time
        time=await nextFrame()
        frames.push(time-prev)
        const pos=board.style.backgroundPosition
        if(pos!==last) cameraUpdates++
        last=pos
      }
      frames.sort((a,b)=>a-b)
      if(!cameraUpdates) throw Error('Pan did not move camera')
      return {fps:+(1000*frames.length/(time-start)).toFixed(1),p95FrameMs:+frames[Math.floor(frames.length*.95)].toFixed(1),
        cameraUpdates,frames:frames.length}
    })
    await page.mouse.up()
    console.log({context:'fresh',...loading,...panning})
    timed.push(loading.afterPaintMs)
    if(process.env.WARM){
      await page.evaluate(()=>navigator.serviceWorker.ready.then(()=>true))
      await page.reload({waitUntil:'commit'})
      await page.waitForFunction(()=>performance.getEntriesByName('mirro:painted').length>0)
      await page.locator('.status[title="Connected"]').waitFor()
      const warm=await page.evaluate(count=>({
        context:'warm',
        drawMs:Math.round(performance.getEntriesByName('mirro:rendered:'+count)[0].startTime),
        afterPaintMs:Math.round(performance.getEntriesByName('mirro:painted')[0].startTime),
        browserHeapBytes:performance.memory?.usedJSHeapSize
      }),count)
      console.log(warm)
      timed.push(warm.afterPaintMs)
    }
  } finally {await context.close()}
}

try {
  for(let i=0;i<Number(process.env.TRIALS||3);i++)await trial()
  if(errors.length) throw Error('Page exceptions during benchmark: '+errors.join(', '))
  if(!timed.length) throw Error('No trials measured')
  const misses=timed.filter(ms=>ms>=2000)
  console.log(misses.length?'MISS':'PASS', 'after-paint <2000 ms:', timed.length-misses.length, 'of',timed.length)
  if(misses.length && process.env.STRICT_LOAD==='1') process.exitCode=1
} finally {await browser.close()}
