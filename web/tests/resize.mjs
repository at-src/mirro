// Real pointer gestures on a fresh evaluation board. No object API writes.
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const base = process.env.BASE_URL || "http://127.0.0.1:4173";
const browser = await chromium.launch({channel: process.env.BROWSER_CHANNEL || "chrome"});
try {
  const scale=1.25;
  const page = await browser.newPage({viewport:{width:1240,height:820}, deviceScaleFactor:scale});
  const res = await page.request.post(base+"/api/eval/session");
  assert.equal(res.status(),200);
  const {owner_token,board_id} = await res.json();
  await page.addInitScript(t=>sessionStorage.setItem("token",t),owner_token);
  await page.goto(base+"/board/"+board_id);
  await expect(page.locator(".status")).toHaveAttribute("title","Connected",{timeout:20000});
  const client=await page.context().newCDPSession(page);
  const button=name=>page.getByRole("button",{name,exact:true});
  const edit=page.locator(".mc-editor");
  const outline=page.locator(".mc-outline");
  const surface=page.locator(".mc-input");
  const paragraph=("Project requirements\n1. Implement authentication\n2. Optimize database queries\n"+
    "3. Improve frontend performance\n4. Deploy production services\n\n"+
    "This is a deliberately long sentence to verify text wrapping.\n").repeat(8);
  async function drag(x,y,dx,dy) {
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.mouse.move(x+dx,y+dy,{steps:3});
    await page.mouse.up();
  }
  async function clearSelection() {
    await page.keyboard.press("Delete");
    await expect(outline).toHaveCount(0);
    await expect(page.locator(".mc-root")).toHaveAttribute("data-rendered-objects","0");
  }
  async function checkViewport() {
    await expect.poll(()=>page.evaluate(()=>{
      const root=document.querySelector(".mc-root");
      const canvas=root.querySelector("canvas").getBoundingClientRect();
      const header=document.querySelector(".top").getBoundingClientRect();
      return root.scrollTop===0 && root.scrollLeft===0 && Math.abs(canvas.top-header.bottom)<1 &&
        Math.abs(canvas.bottom-innerHeight)<1 && Math.abs(canvas.right-innerWidth)<1;
    })).toBe(true);
  }
  async function checkMarquee(reverse=false, inspectPixels=false) {
    const [x,y,dx,dy]=reverse ? [389,256,-166,-87] : [223,169,166,87];
    await page.mouse.move(x,y);
    await page.mouse.down();
    const box=page.locator(".mc-marquee");
    for (const f of [.5,1]) {
      await page.mouse.move(x+dx*f,y+dy*f,{steps:3});
      const b=await box.boundingBox();
      assert.ok(Math.abs(b.x-Math.min(x,x+dx*f))<1 && Math.abs(b.y-Math.min(y,y+dy*f))<1
        && Math.abs(b.width-Math.abs(dx*f))<1 && Math.abs(b.height-Math.abs(dy*f))<1,
        "Selection tracks both the pointer and the initial press");
    }
    await expect(box).toHaveCSS("background-color","rgba(101, 69, 237, 0.12)");
    await expect(box).toHaveCSS("border-top-color","rgb(101, 69, 237)");
    if (inspectPixels) {
      const pixels=await page.screenshot({clip:{x:284,y:198,width:20,height:20}});
      const [r,g,b]=await page.evaluate(async encoded=>{
        const bitmap=await createImageBitmap(await (await fetch("data:image/png;base64,"+encoded)).blob());
        const ctx=document.createElement("canvas").getContext("2d");
        ctx.drawImage(bitmap,0,0,1,1);
        return [...ctx.getImageData(0,0,1,1).data];
      },pixels.toString("base64"));
      assert.ok(g>175 && b>r && r>g,"Selection should show a light purple tint over the board");
    }
    await page.mouse.up();
    await expect(box).toHaveCount(0);
  }
  // Sample the actual Konva preview before releasing the pointer.
  async function ellipsePreview(sx,sy) {
    const x=615,y=415;
    async function painted(dx,dy) {
      return surface.locator("canvas").evaluate(async (el,[px,py])=>{
        await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
        const b=el.getBoundingClientRect();
        return el.getContext("2d").getImageData(
          Math.floor((px-b.left)*el.width/b.width),Math.floor((py-b.top)*el.height/b.height),1,1
        ).data[3]>0;
      },[x+sx*dx,y+sy*dy]);
    }
    await button("Ellipse").click();
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.mouse.move(x+sx,y+sy);
    assert.equal(await painted(-10,-5),false,"No full-sized ellipse on the first pixel of motion");
    await page.mouse.move(x+sx*8,y+sy*28);
    assert.ok(await painted(4,14),"Narrow preview follows the drag direction");
    assert.equal(await painted(14,14),false,"Preview respects the actual pointer width");
    await page.mouse.move(x+sx*190,y+sy*145);
    await page.mouse.up();
    const b=await outline.boundingBox();
    assert.ok(Math.abs(b.x-Math.min(x,x+sx*190))<1 && Math.abs(b.y-Math.min(y,y+sy*145))<1);
    await clearSelection();
  }
  async function frameOverlap(zoom) {
    await button("Rectangle").click();
    await drag(450,300,280,200);
    await button("Frame").click();
    await page.mouse.move(600,220);
    await page.mouse.down();
    await page.mouse.move(900,550,{steps:4});
    async function pixels() {
      return surface.locator("canvas").evaluate(async el=>{
        await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
        const b=el.getBoundingClientRect();
        const ctx=el.getContext("2d");
        const red=x=>ctx.getImageData(Math.round((x-b.left)*el.width/b.width),
          Math.round((400-b.top)*el.height/b.height),1,1).data[0];
        return {preview:red(597),edge:Math.min(red(599),red(600)),inside:red(630),outside:red(570)};
      });
    }
    const drawing=await pixels();
    assert.ok(drawing.preview<drawing.outside-30,"Purple frame preview crosses the rectangle");
    await page.mouse.up();
    await page.mouse.click(320,410);
    await expect(outline).toHaveCount(0);
    const saved=await pixels();
    assert.ok(saved.edge<saved.outside-12,"Unselected frame border stays above the rectangle");
    assert.equal(saved.inside,saved.outside,"Frame background stays behind the rectangle");
    if (zoom===1) {
      const download=page.waitForEvent("download");
      await button("Board menu").click();
      await button("Export SVG").click();
      const svg=await readFile(await (await download).path(),"utf8");
      assert.match(svg,/fill="#efeff575".*fill="#d9e8ff".*fill="none" stroke="#aaa7b9"/);
    }
    await page.keyboard.press("Control+a");
    await clearSelection();
    console.log("PASS",zoom,"frame preview, foreground border and background fill");
  }
  for (const zoom of [.28,.5,1,2]) {
    await button("Reset zoom").click();
    if (zoom!==1) await client.send("Input.dispatchMouseEvent",{
      type:"mouseWheel",x:600,y:410,modifiers:2,deltaX:0,deltaY:-Math.log(zoom)*scale/.009,
    });
    await expect(button("Reset zoom")).toHaveText(Math.round(zoom*100)+"%");
    await checkViewport();
    await frameOverlap(zoom);
    await ellipsePreview(-1,-1);
    await ellipsePreview(-1,1);
    await ellipsePreview(1,-1);
    await ellipsePreview(1,1);
    await button("Ellipse").click();
    await page.mouse.click(615,415);
    const clicked=await outline.boundingBox();
    assert.ok(Math.abs(clicked.width-180*zoom)<1 && Math.abs(clicked.height-136*zoom)<1);
    await clearSelection();
    console.log("PASS",zoom,"ellipse first frame, directional preview and click sizing");
    // Moving the caret offscreen used to scroll the entire drawing surface.
    await button("Ellipse").click();
    await drag(410,630,360,280);
    await page.keyboard.press("Enter");
    await edit.fill(paragraph);
    await edit.press("Control+End");
    await page.setViewportSize({width:1180,height:777});
    await checkViewport();
    await edit.press("Enter");
    await page.setViewportSize({width:1240,height:820});
    await checkViewport();
    const corner=await page.locator(".mc-handle").nth(1).boundingBox();
    await drag(corner.x+5,corner.y+5,20,-20);
    assert.ok(Math.abs((await outline.boundingBox()).width-380)<1,"Resize after offscreen edit");
    await clearSelection();
    await checkMarquee(false,true);
    await page.keyboard.down("Space");
    await drag(474,424,73,-69);
    await page.keyboard.up("Space");
    await checkMarquee(true);
    await button("Comments").click();
    await expect(page.locator(".panel")).toBeVisible();
    await page.setViewportSize({width:1030,height:706});
    await checkMarquee();
    await button("Comments").click();
    await page.setViewportSize({width:1240,height:820});
    await checkViewport();
    await checkMarquee(true);
    for (const kind of ["Rectangle","Ellipse","Sticky note","Text","Frame"]) {
      await button(kind).click();
      await drag(410,265,360,240);
      if (kind==="Text" || kind==="Sticky note") {
        await edit.fill("One\nTwo\nThree\nFour");
        await edit.press("Enter");
      }
      if (kind==="Ellipse") {
        await page.keyboard.press("Enter");
        await edit.fill(paragraph);
        await edit.press("Control+End");
        const inner=await edit.boundingBox();
        assert.ok(Math.hypot(inner.width/360,inner.height/240)<1,"Editor inside ellipse");
        await edit.press("Enter");
        const download=page.waitForEvent("download");
        await button("Board menu").click();
        await button("Export SVG").click();
        const svg=await readFile(await (await download).path(),"utf8");
        assert.ok(svg.includes("…"),"Long ellipse preview is abbreviated");
        // Check every line's outer corners against the ellipse equation.
        assert.ok(await page.evaluate(src=>{
          const svg=new DOMParser().parseFromString(src,"image/svg+xml");
          const ctx=document.createElement("canvas").getContext("2d");
          const [cx,cy,rx,ry]=svg.querySelector("path").getAttribute("d").match(/-?[\d.]+(?:e[+-]?\d+)?/gi).map(Number);
          return [...svg.querySelectorAll("text")].every(row=>{
            const size=Number(row.getAttribute("font-size"));
            ctx.font='500 '+size+'px "Inter Variable",Inter,Arial,sans-serif';
            const x=Math.abs(Number(row.getAttribute("x"))-(cx+rx))+ctx.measureText(row.textContent).width/2;
            const y=Math.abs(Number(row.getAttribute("y"))-cy)+size*.65;
            return Math.hypot(x/rx,y/ry)<=1;
          });
        },svg),"Every rendered line stays inside the ellipse");
      }
      for (const [index,sx,sy] of [[0,-1,-1],[1,1,-1],[2,1,1],[3,-1,1]]) {
        const before=await outline.boundingBox();
        const handle=await page.locator(".mc-handle").nth(index).boundingBox();
        const x=handle.x+handle.width/2, y=handle.y+handle.height/2;
        await page.mouse.move(x,y);
        await expect(surface).toHaveCSS("cursor",sx===sy?"nwse-resize":"nesw-resize");
        // Grab slightly inside the shape rather than requiring pixel precision.
        await drag(x-8*sx,y-7*sy,24*sx,18*sy);
        const after=await outline.boundingBox();
        const near=(a,b)=>Math.abs(a-b)<1.1;
        assert.ok(near(after.width,before.width+24) && near(after.height,before.height+18) &&
          near(after.x,before.x+(sx<0?-24:0)) && near(after.y,before.y+(sy<0?-18:0)),
          JSON.stringify({kind,zoom,index,before,after}));
      }
      if (kind==="Ellipse") {
        await page.keyboard.press("Enter");
        await expect(edit).toHaveValue(paragraph);
        await edit.press("Enter");
      }
      await clearSelection();
    }
    console.log("PASS",Math.round(zoom*100)+"%", "20 corner drags, cursor directions, ellipse bounds, text preservation, canvas and marquee alignment");
  }
  await page.keyboard.press("r");
  await drag(850,500,120,70);
  await page.keyboard.press("0");
  const centered=await outline.boundingBox();
  assert.ok(Math.abs(centered.x+centered.width/2-620)<1,"Fit centers the selection");
  await checkMarquee();
  console.log("PASS selection after fit to content");
} finally {
  await browser.close();
}
