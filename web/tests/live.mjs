// Run against a disposable eval-enabled deployment only. Creates a board and six sessions.
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const base = process.env.BASE_URL || "http://127.0.0.1:5173";
const browsers = [];
const post = async (path, token, body, method = "POST", status = 200) => {
  const res = await fetch(base + "/api" + path, {
    signal: AbortSignal.timeout(22000),
    method,
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + token,
    },
    body: JSON.stringify(body),
  });
  const result = await res.json();
  assert.equal(res.status, status, JSON.stringify(result.detail));
  return result;
};
const errors = [];
const button = (page, name) => page.getByRole("button", { name, exact: true });
async function download(page, name) {
  const [file] = await Promise.all([
    page.waitForEvent("download", { timeout: 25000 }),
    button(page, name).click(),
  ]);
  return readFile(await file.path());
}
async function exported(page, format) {
  await button(page, "Board menu").click();
  return download(page, "Export " + format);
}
async function verifyBoard(page, labels) {
  const svg = (await exported(page, "SVG")).toString("utf8");
  const actual = await page.evaluate((source) => {
    const doc = new DOMParser().parseFromString(source, "image/svg+xml");
    if (doc.querySelector("parsererror")) throw new Error("Invalid SVG");
    return Array.from(doc.querySelectorAll("text"), (node) => node.textContent);
  }, svg);
  assert.deepEqual(actual.sort(), [...labels].sort());
}
try {
  for (let n = 0; n < (process.env.SIX_BROWSERS ? 6 : 1); n++) {
    browsers.push(
      await chromium.launch({
        channel: process.env.BROWSER_CHANNEL || "chrome",
      }),
    );
  }
  const { board_id, owner_token, editor_token, viewer_token, commenter_token } =
    await post("/eval/session");
  const path = "/boards/" + board_id;
  const list = async () =>
    (await post(path + "/objects", viewer_token, undefined, "GET")).objects;
  const newObject = {
    type: "sticky",
    x: 20,
    y: 50,
    w: 150,
    h: 150,
    text: "from API",
  };
  for (const token of [viewer_token, commenter_token])
    await post(path + "/objects", token, newObject, "POST", 403);
  const { id } = await post(path + "/objects", editor_token, newObject);
  await post(
    path + "/objects/" + id,
    owner_token,
    { text: "from PATCH" },
    "PATCH",
  );
  const invite = await post(path + "/shares", owner_token, { role: "editor" });
  const tokens = [owner_token, editor_token];
  for (let i = 2; i < 6; i++) {
    const { token } = await post("/auth/register", "", {
      name: "Writer " + i,
      email: crypto.randomUUID() + "@example.org",
      password: crypto.randomUUID(),
    });
    await post("/join", token, { token: invite.token });
    tokens.push(token);
  }
  const tabs = await Promise.all(
    Array.from({ length: 6 }, async (_, i) => {
      const page = await browsers[i % browsers.length].newPage({
        viewport: { width: 1280, height: 810 },
      });
      page.on("pageerror", (e) => {
        errors.push(e.message);
        console.error(e.message);
      });
      await page.goto(
        base +
          "/board/" +
          board_id +
          (i % 2 && process.env.REPLICAS ? "?replica=2" : "") +
          "#token=" +
          tokens[i],
      );
      await page.getByLabel("Whiteboard").waitFor({ timeout: 20000 });
      await expect(page.locator(".status")).toHaveAttribute(
        "title",
        "Connected",
      );
      return page;
    }),
  );
  console.log(
    "6 independent contexts online in",
    browsers.length,
    "browser processes",
  );
  await Promise.all(
    tabs.map((t) =>
      expect(t.locator(".people")).toHaveText(/\+1$/, { timeout: 10000 }),
    ),
  );
  console.log("presence converged across all six accounts");
  await tabs[0].mouse.move(485, 324);
  await expect(
    tabs[1].locator(".mc-peer span").filter({ hasText: /^Owner$/ }),
  ).toBeVisible({ timeout: 10000 });
  async function write(page, i) {
    await page
      .getByRole("button", { name: "Sticky note", exact: true })
      .click();
    await page.mouse.click(320 + 250 * (i % 3), 235 + 245 * Math.floor(i / 3));
    await page.locator(".stage textarea").fill("browser-" + i);
    await page.keyboard.press("Enter");
  }
  await Promise.all(tabs.map(write));
  const texts = async () => (await list()).map((o) => o.text).sort();
  await expect
    .poll(texts, { timeout: 10000 })
    .toEqual(["from PATCH", ...tabs.map((_, i) => "browser-" + i)].sort());
  console.log("browser → API all independent writes present");
  const page = tabs[0];
  const original = await texts();
  await button(page, "Undo").click();
  await expect
    .poll(async () => (await texts()).filter(Boolean), { timeout: 10000 })
    .toEqual(original.filter((x) => x !== "browser-0"));
  await button(page, "Redo").click();
  await expect.poll(texts, { timeout: 10000 }).toEqual(original);
  console.log("Owner undo and redo preserved the other five writers");
  const { id: live } = await post(path + "/objects", editor_token, {
    ...newObject,
    x: 1080,
    y: 400,
    text: "new object",
  });
  await Promise.all(
    tabs.map((t) =>
      expect(t.locator(".mc-root")).toHaveAttribute(
        "data-rendered-objects",
        "8",
      ),
    ),
  );
  const expected = [...original, "new object"];
  await Promise.all(tabs.map((tab) => verifyBoard(tab, expected)));
  const png = await exported(page, "PNG");
  const pdf = await exported(page, "PDF");
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert(png.readUInt32BE(16) > 0 && png.readUInt32BE(20) > 0);
  assert(
    pdf.subarray(0, 5).toString() === "%PDF-" &&
      pdf.includes("%%EOF") &&
      pdf.includes("/Image"),
  );
  console.log(
    "Verified all six SVG contents, cursor identity and PNG/PDF downloads",
  );
  await page.screenshot({ path: "test-results/board.png" });
  await page.context().setOffline(true);
  await page.evaluate(() => dispatchEvent(new Event("offline")));
  await expect(page.locator(".status")).toHaveText("Offline");
  await write(page, 6);
  assert(!(await texts()).includes("browser-6"));
  await post(
    path + "/objects/" + live,
    editor_token,
    { text: "online" },
    "PATCH",
  );
  await page.context().setOffline(false);
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await expect
    .poll(texts, { timeout: 10000 })
    .toEqual(
      [
        "from PATCH",
        "online",
        ...Array.from({ length: 7 }, (_, i) => "browser-" + i),
      ].sort(),
    );
  console.log("offline merge passed");
  const restoredTexts = await texts();
  const offline = tabs[5];
  await offline.context().setOffline(true);
  await offline.evaluate(() => dispatchEvent(new Event("offline")));
  await expect(offline.locator(".status")).toHaveText("Offline");
  await write(offline, 7);
  assert(!(await texts()).includes("browser-7"));
  const { id: vid } = await post(path + "/versions", owner_token, {
    name: "Checkpoint",
  });
  await post(path + "/objects", editor_token, {
    ...newObject,
    text: "temporary",
  });
  await post(path + "/versions/" + vid + "/restore", owner_token, {});
  // Chromium dispatches "online" itself. A second synthetic event races
  // the reload triggered by rejection of the stale generation (4409).
  await offline.context().setOffline(false);
  await expect.poll(texts).not.toContain("temporary");
  await Promise.all(
    tabs.map((t) =>
      expect(t.locator(".recovery")).toBeVisible({ timeout: 12000 }),
    ),
  );
  await Promise.all(
    tabs.map((t) =>
      expect(t.locator(".status")).toHaveAttribute("title", "Connected", {
        timeout: 20000,
      }),
    ),
  );
  // Once all six sockets have joined the new generation, the first read
  // must already agree. Never poll past a stale or resurrected edit.
  const startRead = performance.now();
  assert.deepEqual(await texts(), restoredTexts);
  console.log("First read after all six rejoined (ms)", Math.round(performance.now()-startRead));
  const previous = JSON.parse(
    (await download(offline, "Download previous copy")).toString("utf8"),
  );
  assert(Object.values(previous).some((o) => o.text === "browser-7"));
  await verifyBoard(offline, restoredTexts);
  console.log("Offline edit recovered in the previous copy only");
  console.log("all browsers entered restored generation");
  assert.deepEqual(errors, []);
} finally {
  await Promise.all(browsers.map((browser) => browser.close()));
}
