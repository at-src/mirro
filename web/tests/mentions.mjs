// Use an isolated evaluation board. Vite routes ?replica=2 to the second sync server.
import { chromium, expect as check } from "@playwright/test";
import assert from "node:assert/strict";

const expect = check.configure({ timeout: 15000 });
const base = process.env.BASE_URL || "http://127.0.0.1:4173";
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome" });
const button = (page, name) => page.getByRole("button", { name, exact: true });
const badge = page => page.locator(".bell i");
const connected = page => expect(page.locator(".status")).toHaveAttribute("title", "Connected", { timeout: 30000 });

async function api(path, token, body) {
  const response = await fetch(base + "/api" + path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200, path);
  return response.json();
}

try {
  const { board_id, owner_token, editor_token } = await api("/eval/session", null, {});
  const board = "/board/" + board_id;
  const add = x => api("/boards/" + board_id + "/objects", owner_token,
    { type: "sticky", x, y: 150, w: 180, h: 150, text: "Review" });
  const target = await add(3000);
  const other = await add(250);
  const signals = new Map();
  async function open(token, thread, replica) {
    const page = await browser.newPage();
    page.setDefaultTimeout(20000);
    signals.set(page, 0);
    page.on("websocket", ws => ws.on("framereceived", ({ payload }) => {
      if (payload[0] === 5 && (payload[1] & 2)) signals.set(page, signals.get(page) + 1);
    }));
    await page.addInitScript(({ token, origin, replica }) => {
      if (location.origin !== origin) return;
      sessionStorage.setItem("token", token);
      // Inbox navigation builds a fresh URL. Keep the Vite routing hint
      // through reloads so the reply also crosses replicas.
      if (replica === 2 && !new URL(location.href).searchParams.has("replica")) {
        const url = new URL(location.href);
        url.searchParams.set("replica", "2");
        history.replaceState(history.state, "", url);
      }
    }, { token, origin: new URL(base).origin, replica });
    await page.goto(base + board + "?thread=" + thread + "&replica=" + replica);
    await connected(page);
    await expect(page.locator(".mc-outline")).toHaveAttribute("data-object-id", thread);
    return page;
  }
  const [owner, editor] = await Promise.all([open(owner_token, target.id, 1), open(editor_token, other.id, 2)]);
  const inbox = async token => (await api("/notifications", token)).notifications;
  const hidden = (page, value) => page.evaluate(hide => {
    // React Query normally suspends interval refetches in background tabs.
    if (hide) Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    else delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  }, value);
  async function mention(from, to, name, message) {
    const input = from.locator(".composer textarea");
    // The @ button previously inserted Review@Editor, which failed name matching.
    if (name === "Editor") {
      await input.fill("Review");
      await from.getByTitle("Mention", { exact: true }).click();
    } else await input.fill("@");
    await button(from, "@" + name).click();
    assert.equal((await input.inputValue()).trim(), (name === "Editor" ? "Review " : "") + "@" + name);
    await input.press("End");
    await input.pressSequentially(message);
    const before = signals.get(to);
    await hidden(to, true);
    const started = Date.now();
    const request = from.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/comments"));
    await button(from, "Post").click();
    assert.equal((await request).postDataJSON().mentions?.length, 1);
    await expect(badge(to)).toHaveText("1");
    await expect(badge(to)).toBeVisible();
    console.log(name, "background notification observed after", Date.now() - started, "ms");
    assert.ok(signals.get(to) > before, "Expected a realtime invalidation before foregrounding");
    await hidden(to, false);
  }
  async function follow(page, token, sender, preview) {
    const rows = await inbox(token);
    assert.equal(rows.length, 1, "Reply + mention should produce exactly one notification");
    assert.equal(rows[0].read, false);
    assert.equal(rows[0].kind, "mention");
    assert.equal(rows[0].object_id, target.id);
    await page.locator(".bell").click();
    const item = page.locator(".inboxItem");
    await expect(item).toHaveCount(1);
    for (const value of [sender, preview, "Evaluation board"]) await expect(item).toContainText(value);
    await expect(item.locator("time")).toBeVisible();
    assert.equal(Date.parse(await item.locator("time").getAttribute("datetime")), Date.parse(rows[0].created_at));
    await item.click();
    await expect(page.locator(".inboxItem")).toHaveCount(0);
    await expect(page.locator(".panel .comment").filter({ hasText: preview })).toBeVisible();
    await expect(page.locator(".mc-outline")).toHaveAttribute("data-object-id", target.id);
    await expect(page.locator(".mc-outline")).toBeInViewport();
    assert.equal(new URL(page.url()).pathname, board);
    await expect.poll(async () => (await inbox(token))[0].read).toBe(true);
    await page.reload();
    await connected(page);
    await page.locator(".bell").click();
    await expect(item).toContainText(preview);
    await expect(badge(page)).toHaveCount(0);
    await button(page.getByRole("dialog", { name: "Notifications" }), "Close").click();
  }

  await mention(owner, editor, "Editor", "Please review");
  await editor.reload();
  await connected(editor);
  await expect(badge(editor)).toHaveText("1");
  await follow(editor, editor_token, "Owner", "Please review");
  await button(editor, "Reply").click();
  await mention(editor, owner, "Owner", "Looks good");
  await expect(owner.locator(".replies .comment")).toContainText("Looks good");
  await follow(owner, owner_token, "Editor", "Looks good");
  await owner.locator(".composer textarea").fill("@Owner A note to myself");
  await button(owner, "Post").click();
  await expect(editor.locator(".comment").filter({ hasText: "A note to myself" })).toBeVisible();
  assert.equal((await inbox(owner_token)).length, 1, "Self-mention must not create a new notification");
  console.log("PASS reciprocal mentions, reply, thread focus, read persistence, deduplication and self-mention");

  // A second session on a different board should receive only an inbox hint.
  const elsewhere = await api("/boards", owner_token, {name: "Other workspace board"});
  const tab = await browser.newPage();
  await tab.addInitScript(({origin, token}) => {
    if (location.origin === origin) sessionStorage.setItem("token", token);
  }, { origin: new URL(base).origin, token: owner_token });
  await tab.goto(base+"/board/"+elsewhere.id);
  await connected(tab);
  for (const text of ["@Owner first follow-up","@Owner second follow-up"]) {
    await api("/boards/"+board_id+"/comments",editor_token,{object_id:target.id,text});
  }
  await expect(badge(tab)).toHaveText("2");
  await expect(badge(owner)).toHaveText("2");
  await tab.locator(".bell").click();
  await tab.locator(".inboxItem").filter({hasText:"second follow-up"}).click();
  await tab.waitForURL(u=>u.pathname===board && u.searchParams.get("thread")===target.id);
  await connected(tab);
  await expect(tab.locator(".mc-outline")).toHaveAttribute("data-object-id", target.id);
  await expect(tab.locator(".panel .comment").filter({hasText:"second follow-up"})).toBeInViewport();
  await expect(badge(tab)).toHaveText("1");
  await expect(badge(owner)).toHaveText("1");
  console.log("PASS cross-board navigation, two unread alerts and read sync across sessions");
  await api("/boards/"+board_id+"/comments",editor_token,{object_id:target.id,text:"@Owner last follow-up"});
  await expect(badge(tab)).toHaveText("2");
  await tab.locator(".bell").click();
  const markAll = button(tab, "Mark all as read");
  await markAll.click();
  await expect(markAll).toHaveCount(0);
  await expect(tab.locator(".inboxItem")).toHaveCount(4);
  await expect(badge(tab)).toHaveCount(0);
  await expect(badge(owner)).toHaveCount(0);
  await tab.reload();
  await connected(tab);
  await tab.locator(".bell").click();
  await expect(tab.locator(".inboxItem")).toHaveCount(4);
  await expect(markAll).toHaveCount(0);
  assert.ok((await inbox(owner_token)).every(n => n.read));
  console.log("PASS mark all as read across sessions and reload, with inbox history intact");
} finally {
  await browser.close();
}
