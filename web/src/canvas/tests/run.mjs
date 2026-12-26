// From web/ run node src/canvas/tests/run.mjs
// Set CHROME_PATH to use an existing Chrome binary instead of Playwright Chromium.
import { createServer } from 'vite'
import { chromium } from '@playwright/test'
import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'

const server = await createServer({
  configFile:false,
  server:{host:'127.0.0.1',port:5473,hmr:false},
  esbuild:{jsx:'automatic'},
  cacheDir:'node_modules/.vite-canvas-test',
  optimizeDeps:{include:['react','react-dom/client','react/jsx-runtime','react-konva','yjs','y-protocols/awareness','lucide-react','jspdf']},
})
let browser
try {
  await server.listen()
  browser = await chromium.launch({executablePath:process.env.CHROME_PATH})
  const page = await browser.newPage({viewport:{width:1200,height:820}})
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('pageerror',e=>{ console.error(e.message); errors.push(e.message) })
  page.on('console',msg=>{if(msg.type()==='error') console.error(msg.text())})
  const root = server.resolvedUrls.local[0]
  await page.goto(root+'src/canvas/tests/fixture.html',{waitUntil:'domcontentloaded',timeout:60000})
  assert.equal(await page.evaluate(async () => {
    const { plainText } = await import('/src/canvas/model.ts')
    return plainText('X\0\ud800Y🧪Z\udc00')
  }), 'X\ufffdY🧪Z\ufffd')
  const tool = name => page.locator('[data-tool="'+name+'"]').click()
  const board = () => page.evaluate(()=>window.board())
  async function drag(x,y,a,b) {
    await page.mouse.move(x,y)
    await page.mouse.down()
    await page.mouse.move(a,b,{steps:5})
    await page.mouse.up()
  }
  await tool('sticky')
  await page.mouse.click(300,325)
  await page.getByRole('textbox').fill('Review <objects> & export')
  await page.keyboard.press('Enter')
  const [note] = await board()
  assert.equal(note.text,'Review <objects> & export')
  await drag(300,325,350,375)
  assert.equal((await board())[0].x,note.x+50)
  await page.keyboard.press('Control+z')
  assert.equal((await board())[0].x,note.x)
  await page.keyboard.press('Control+Shift+z')
  assert.equal((await board())[0].x,note.x+50)
  await drag(442,459,462,479)
  assert.equal((await board())[0].w,note.w+20)
  await page.evaluate(id=>window.remoteMove(id),note.id)
  await page.keyboard.press('Control+z')
  assert.equal((await board())[0].x,173)
  assert.equal((await board())[0].w,note.w)
  await tool('ellipse')
  await drag(500,280,700,400)
  await tool('connector')
  await drag(300,320,600,320)
  const [ ,ellipse,edge] = await board()
  assert.equal(edge.from,note.id)
  assert.equal(edge.to,ellipse.id)
  await tool('rect')
  await drag(800,240,1010,360)
  await tool('text')
  await page.mouse.click(400,600)
  await page.getByRole('textbox').fill('Heading')
  await page.keyboard.press('Enter')
  await tool('frame')
  await drag(160,180,1080,720)
  assert.equal((await board()).length,6)
  await drag(800,720,840,740)
  assert.equal((await board())[0].x,213)
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Control+d')
  assert.equal((await board()).length,12)
  await page.keyboard.press('Control+z')
  assert.equal((await board()).length,6)
  for (const format of ['svg','png','pdf']) {
    const next=page.waitForEvent('download')
    await page.evaluate(kind=>window.canvas.current.exportAs(kind),format)
    const download=await next
    assert.equal(download.suggestedFilename(),'Mirro.'+format)
    assert.ok((await stat(await download.path())).size>1000)
  }
  for (const name of ['retro','journey']) {
    await page.evaluate(name=>window.canvas.current.template(name),name)
    assert.equal((await board()).length,name==='retro'?14:20)
    await page.keyboard.press('Control+z')
  }
  // A drag preview must not overwrite a concurrent edit to an untouched field.
  await page.reload({waitUntil:'domcontentloaded',timeout:60000})
  await page.locator('.mc-root').waitFor()
  assert.deepEqual(await board(),[], 'Reload must mount a fresh fixture')
  await tool('rect')
  await drag(400,300,600,450)
  const [initial]=await board()
  await page.mouse.move(600,450)
  await page.mouse.down()
  await page.mouse.move(635,475)
  await page.evaluate(id=>window.remoteMove(id),initial.id)
  await page.mouse.up()
  const [resized]=await board()
  assert.equal(resized.x,173,'Resize preserved the concurrent horizontal move')
  assert.equal(resized.w,235)
  await page.keyboard.press('Control+z')
  const [undone]=await board()
  assert.equal(undone.x,173)
  assert.equal(undone.w,initial.w)

  // Two emoji can share a UTF-16 high surrogate, so edit boundaries matter.
  await tool('sticky')
  await page.mouse.click(750,600)
  const input=page.getByRole('textbox')
  await input.fill('Test 🧠')
  await input.fill('Test 🧪')
  assert.equal((await board())[1].text,'Test 🧪')
  // These two code points share their low surrogate instead.
  await input.fill('Test '+String.fromCodePoint(0x10000))
  await input.fill('Test '+String.fromCodePoint(0x10400))
  await page.keyboard.press('Enter')
  assert.equal((await board())[1].text,'Test '+String.fromCodePoint(0x10400))
  await page.mouse.move(750,600)
  await page.mouse.down()
  await page.mouse.move(750,640)
  const sticky=(await board())[1]
  await page.evaluate(id=>window.remoteMove(id),sticky.id)
  await page.mouse.up()
  const moved=(await board())[1]
  assert.equal(moved.x,173,'Vertical drag preserved the concurrent horizontal move')
  assert.equal(moved.y,sticky.y+40)

  // A new object should remain above a pre-existing same-layer shape,
  // even if its random ID sorts earlier.
  await page.evaluate(()=>window.remoteInsert())
  await tool('sticky')
  await page.mouse.click(478,350)
  await input.fill('Front')
  await page.keyboard.press('Enter')
  const front=(await board()).at(-1)
  await page.mouse.click(478,350)
  const selected=await page.locator('.mc-outline').getAttribute('data-object-id')
  assert.equal(selected,front.id)
  assert.deepEqual(errors,[])
  console.log('Canvas browser checks passed')
} finally {
  await browser?.close()
  await server.close()
}
