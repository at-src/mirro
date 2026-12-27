// Run only on an evaluation-enabled Mirro origin. Uses a fresh board.
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";

const base=process.env.BASE_URL || "http://127.0.0.1:4173";
const browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL || "chrome"});
try {
  const page=await browser.newPage({viewport:{width:1240,height:820}});
  const session=await page.request.post(base+"/api/eval/session");
  assert.equal(session.status(),200);
  const {board_id,owner_token}=await session.json();
  await page.addInitScript(t=>sessionStorage.setItem("token",t),owner_token);
  await page.goto(base+"/board/"+board_id);
  await expect(page.locator(".status")).toHaveAttribute("title","Connected",{timeout:20000});
  const key=k=>page.keyboard.press(k);
  const tool=id=>page.locator('[data-tool="'+id+'"]');
  const active=id=>expect(tool(id)).toHaveAttribute("aria-pressed","true");
  const count=n=>expect(page.locator(".mc-root")).toHaveAttribute("data-rendered-objects",String(n));
  const input=page.locator(".mc-editor");
  const outline=page.locator(".mc-outline");
  const tip=()=>tool("pan").evaluate(el=>getComputedStyle(el,"::after").content);
  await tool("pan").click();
  await key("c"); // leave the mouse parked over Pan
  await active("comment");
  await expect(page.locator(".mc-input")).toBeFocused();
  assert.equal(await tip(),"none");
  await key("Tab");
  await key("Tab");
  await expect(tool("pan")).toBeFocused();
  assert.match(await tip(),/Pan/);
  await key("Space");
  await active("pan");
  for (const [k,id] of Object.entries({v:"select",h:"pan",n:"sticky",r:"rect",o:"ellipse",
    t:"text",l:"connector",f:"frame",c:"comment",Escape:"select"})) {
    await key(k);
    await active(id);
    await expect(page.locator('[data-tool][aria-pressed=true]')).toHaveCount(1);
  }
  console.log("PASS drawing shortcuts, Escape, tooltip dismissal and Tab focus");

  await key("n");
  await page.mouse.click(500,410);
  await input.fill("original");
  await key("Enter");
  await key("Control+c");
  await key("Control+v");
  await count(2);
  await key("Enter");
  await input.fill("copy");
  await key("Enter");
  await key("Control+d");
  await count(3);
  await key("Delete");
  await count(2);
  await key("Control+z");
  await count(3);
  await key("Control+Shift+z");
  await count(2);
  await page.mouse.click(557,465);
  await key("Backspace");
  await count(1);
  await page.mouse.click(500,410);
  const before=await outline.boundingBox();
  // Moving one note can look like a successful pan. Check the camera as
  // well as the note, including when the mouse reaches the board first.
  const grid=()=>page.locator(".mc-root").evaluate(el=>
    [el.style.backgroundPositionX,el.style.backgroundPositionY].map(parseFloat));
  async function pan(x,y,dx,dy,mouseFirst=false) {
    const [left,top]=await grid();
    await page.mouse.move(x,y);
    if (mouseFirst) await page.mouse.down();
    await page.keyboard.down("Space");
    if (!mouseFirst) await page.mouse.down();
    await page.mouse.move(x+dx,y+dy,{steps:5});
    await expect.poll(grid).toEqual([left+dx,top+dy]);
    await expect(page.locator(".mc-marquee")).toHaveCount(0);
    await page.mouse.up();
    await page.keyboard.up("Space");
    await count(1);
  }
  await pan(500,410,60,45);
  await pan(560,455,-60,-45,true);
  await pan(500,410,60,45);
  const after=await outline.boundingBox();
  assert.equal(after.x-before.x,60);
  assert.equal(after.y-before.y,45);
  await active("select");
  await pan(300,245,80,30,true);
  await pan(380,275,-80,-30);
  await tool("rect").click();
  await pan(560,455,25,15);
  await active("rect");
  await pan(585,470,-25,-15,true);
  await active("rect");
  await key("v");
  await page.mouse.click(560,455);
  await expect(outline).toHaveCount(1);
  assert.deepEqual(await outline.boundingBox(),after);
  console.log("PASS copy, paste, duplicate, delete, backspace, undo, redo and temporary pan");

  await page.mouse.dblclick(560,455);
  await expect(input).toHaveValue("original");
  const typed="vhnrotlfc 0123456789";
  await page.keyboard.type(typed);
  await expect(input).toHaveValue(typed);
  await key("Backspace");
  const trimmed=typed.slice(0,-1);
  await expect(input).toHaveValue(trimmed);
  await key("Control+a");
  assert.equal(await input.evaluate(el=>el.selectionEnd-el.selectionStart),trimmed.length);
  await key("Control+c");
  await key("ArrowRight");
  await key("Control+v");
  await expect(input).toHaveValue(trimmed+trimmed);
  await key("Escape");
  await expect(input).toHaveCount(0);
  await active("select");
  await count(1);
  console.log("PASS editing isolates shortcut letters, digits, text selection, clipboard and Escape");
} finally {
  await browser.close();
}
