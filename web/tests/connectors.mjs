// Run against an assessment-enabled origin. Only the new evaluation board is edited.
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";

const base = process.env.BASE_URL || "http://127.0.0.1:4173";
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome" });
try {
  const http = await browser.newContext();
  const session = await http.request.post(base + "/api/eval/session");
  assert.equal(session.status(), 200);
  const { board_id, owner_token, editor_token } = await session.json();
  const endpoint = base + "/api/boards/" + board_id + "/objects";
  const headers = { Authorization: "Bearer " + owner_token };
  async function object(type, x, y, w, h) {
    // Coordinates here are relative to the canvas at its initial camera.
    const r = await http.request.post(endpoint, {
      headers, data: { type, x: x - 92, y: y - 100, w, h, text: "" },
    });
    assert.equal(r.status(), 200);
    return (await r.json()).id;
  }
  const ellipse = await object("ellipse", 200, 240, 210, 80);
  const rect = await object("rect", 700, 220, 170, 120);
  async function endpoints() {
    const response = await http.request.get(endpoint, { headers });
    const { objects } = await response.json();
    return objects.filter(o => o.type === "connector").map(o => [o.from, o.to]);
  }
  const connected = async page => {
    await expect(page.locator(".status")).toHaveAttribute("title", "Connected", { timeout: 20000 });
  };
  async function open(token) {
    const page = await browser.newPage({ viewport: { width: 1300, height: 800 } });
    await page.addInitScript(t => sessionStorage.setItem("token", t), token);
    await page.goto(base + "/board/" + board_id);
    await connected(page);
    return page;
  }
  const [owner, editor] = await Promise.all([open(owner_token), open(editor_token)]);
  const canvas = await owner.locator(".mc-input").boundingBox();
  const action = (page, name) => page.getByRole("button", { name, exact: true }).click();
  const move = (page, x, y) => page.mouse.move(canvas.x + x, canvas.y + y, { steps: 5 });
  async function drag(page, x, y, toX, toY) {
    await move(page, x, y);
    await page.mouse.down();
    await move(page, toX, toY);
    await page.mouse.up();
  }
  async function checkHandles(page, left, right) {
    await expect.poll(() => page.locator(".mc-handle").evaluateAll(nodes =>
      nodes.map(n => Math.round(parseFloat(n.style.left)))
    )).toEqual([left, right]);
  }

  await action(owner, "Connector");
  await drag(owner, 424, 280, 686, 280);
  await expect.poll(endpoints).toEqual([[ellipse, rect]]);
  await expect(editor.locator(".mc-root")).toHaveAttribute("data-rendered-objects", "3");
  await editor.mouse.click(canvas.x + 550, canvas.y + 280);
  await checkHandles(editor, 410, 700);
  await drag(editor, 305, 280, 275, 280);
  await checkHandles(owner, 380, 700);
  await drag(editor, 380, 320, 420, 320);
  await checkHandles(owner, 420, 700);
  await action(editor, "Undo");
  await checkHandles(owner, 380, 700);
  await action(editor, "Redo");
  await checkHandles(owner, 420, 700);
  await owner.reload();
  await connected(owner);
  await owner.mouse.click(canvas.x + 550, canvas.y + 280);
  await checkHandles(owner, 420, 700);

  // Read the actual handle locations for every reconnect.
  async function dragEnd(index, x, y) {
    const handle = await owner.locator(".mc-handle").nth(index).boundingBox();
    await drag(owner, handle.x + handle.width / 2 - canvas.x,
      handle.y + handle.height / 2 - canvas.y, x, y);
  }
  await dragEnd(0, 480, 440);
  await dragEnd(1, 650, 440);
  await expect.poll(endpoints).toEqual([[undefined, undefined]]);
  await dragEnd(0, 434, 280);
  await dragEnd(1, 686, 280);
  await expect.poll(endpoints).toEqual([[ellipse, rect]]);
  await action(owner, "Undo");
  await expect.poll(endpoints).toEqual([[ellipse, undefined]]);
  await action(owner, "Redo");
  await expect.poll(endpoints).toEqual([[ellipse, rect]]);
  await checkHandles(owner, 420, 700);
  await dragEnd(1, 690, 244);
  const tip = async () => owner.locator(".mc-handle").nth(1).evaluate(n =>
    [parseFloat(n.style.left),parseFloat(n.style.top)].map(Math.round));
  await expect.poll(tip).toEqual([700,244]);
  // The selected position is 20% down the left edge. The second browser
  // moves the target, then increases its height from 120 to 180.
  await drag(editor, 780, 280, 840, 360);
  await expect.poll(tip).toEqual([760,324]);
  await drag(editor, 930, 420, 965, 480);
  await expect.poll(tip).toEqual([760,336]);
  await expect.poll(async () => {
    const response = await http.request.get(endpoint, { headers });
    const edge = (await response.json()).objects.find(o=>o.type==="connector");
    return [typeof edge.fromAngle,typeof edge.toAngle];
  }).toEqual(["number","number"]);
  await owner.reload();
  await connected(owner);
  await owner.mouse.click(canvas.x+590,canvas.y+308);
  await expect.poll(tip).toEqual([760,336]);
  console.log("PASS off-center attachment, cross-browser move and non-uniform resize, reload");
  console.log("PASS connector snap, cross-browser move and resize, reload, detach, reconnect, undo and redo");
} finally {
  await browser.close();
}
