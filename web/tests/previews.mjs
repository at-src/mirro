// Two isolated browsers. Observe the receiving canvas while the mouse is held.
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";

const base=process.env.BASE_URL || "http://127.0.0.1:4173";
const browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL || "chrome"});
try {
  const request=await browser.newContext();
  const response=await request.request.post(base+"/api/eval/session");
  assert.equal(response.status(),200);
  const {board_id,editor_token,viewer_token}=await response.json();
  async function objects() {
    const res=await request.request.get(base+"/api/boards/"+board_id+"/objects",{
      headers:{Authorization:"Bearer "+viewer_token},
    });
    assert.equal(res.status(),200);
    return (await res.json()).objects;
  }
  let sentPreviews=0;
  async function open(token) {
    const p=await browser.newPage({viewport:{width:1240,height:820}});
    if (token===editor_token) p.on("websocket",socket=>socket.on("framesent",({payload})=>{
      if (payload[0]===1 && payload.includes('"preview":[')) sentPreviews++;
    }));
    await p.addInitScript(t=>sessionStorage.setItem("token",t),token);
    await p.goto(base+"/board/"+board_id);
    await expect(p.locator(".status")).toHaveAttribute("title","Connected",{timeout:20000});
    return p;
  }
  const [a,b]=await Promise.all([open(editor_token),open(viewer_token)]);
  const preview=b.locator(".mc-preview");
  const key=k=>a.keyboard.press(k);
  const mouse=a.mouse;
  const count=n=>expect(b.locator(".mc-root")).toHaveAttribute("data-rendered-objects",String(n));
  const gone=()=>expect(preview).toHaveCount(0);
  async function reconnect(page) {
    // Exercise the app's connection lifecycle without a reload or another
    // pointer move that would hide a missed preview after sync.
    await page.evaluate(()=>window.dispatchEvent(new Event("offline")));
    await expect(page.locator(".status")).toHaveText("Offline");
    await gone();
    await page.evaluate(()=>window.dispatchEvent(new Event("online")));
    await expect(page.locator(".status")).toHaveAttribute("title","Connected",{timeout:10000});
    await expect(preview.locator("rect")).toBeVisible({timeout:2500});
  }
  async function start(x,y) {
    await mouse.move(x,y);
    await mouse.down();
  }
  async function step(x,y,left,top,w,h) {
    await mouse.move(x,y,{steps:4});
    const rect=preview.locator("rect");
    // SVG boundingBox includes the stroke. Check the centerline geometry.
    await expect.poll(()=>rect.evaluate(el=>{
      const box=el.getBBox(), offset=el.ownerSVGElement.getBoundingClientRect();
      return [offset.x+box.x,offset.y+box.y,box.width,box.height].map(Math.round);
    },undefined,{timeout:3000})).toEqual([left,top,w,h]);
    await expect(preview).toHaveCSS("pointer-events","none");
  }
  // A single movement followed immediately by release used to get dropped
  // when the hover cursor had used the most recent throttle interval.
  await key("r");
  await start(300,270);
  await mouse.move(345,300);
  await mouse.up();
  await count(1);
  await expect.poll(()=>sentPreviews).toBeGreaterThan(0);
  await key("Control+z");
  await count(0);
  await key("r");
  await start(300,270);
  await step(380,330,300,270,80,60);
  await step(500,410,300,270,200,140);
  await count(0);
  assert.deepEqual(await objects(),[]);
  await mouse.up();
  await gone();
  await count(1);
  const [before]=await objects();
  await start(400,340);
  await step(460,360,360,290,200,140);
  await reconnect(b);
  await reconnect(a);
  console.log("PASS held move preview returns after viewer and editor reconnect without refreshing");
  await step(530,405,430,335,200,140);
  assert.deepEqual(await objects(),[before]);
  await mouse.up();
  await gone();
  await expect.poll(async()=>(await objects())[0].x).toBe(before.x+130);
  await start(630,475);
  await step(690,505,430,335,260,170);
  assert.equal((await objects())[0].w,200);
  await mouse.up();
  await gone();
  await expect.poll(async()=>(await objects())[0].w).toBe(260);
  console.log("PASS viewer followed drawing, movement and resize before commit");
  await key("Control+z");
  await expect.poll(async()=>(await objects())[0].w).toBe(200);
  await key("Control+z");
  await expect.poll(objects).toEqual([before]);
  await key("Control+z");
  await count(0);
  await key("Control+Shift+z");
  await count(1);
  await key("o");
  await start(800,300);
  await mouse.move(980,430,{steps:5});
  await expect(preview.locator("ellipse")).toBeVisible();
  await key("Escape");
  await mouse.up();
  await gone();
  await b.waitForTimeout(1150); // A scheduled refresh must not resurrect the preview.
  await gone();
  await key("Control+z");
  await count(0);
  console.log("PASS cancellation and one undo per completed gesture");
  await key("n");
  await start(320,280);
  await mouse.move(500,480,{steps:4});
  await expect(preview.locator("rect")).toBeVisible();
  await a.close();
  await gone();
  assert.deepEqual(await objects(),[]);
  console.log("PASS disconnect clears unfinished sticky without persisting it");
} finally {
  await browser.close();
}
