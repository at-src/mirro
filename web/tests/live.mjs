// Run against a disposable eval-enabled deployment only. Creates a board and six sessions.
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
const base = process.env.BASE_URL || "http://127.0.0.1:5173";
const browsers = [];
const post = async (path, token, body, method = "POST", status = 200) => {
  const res = await fetch(base + "/api" + path, {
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
try {
  for (let n = 0; n < (process.env.SIX_BROWSERS ? 6 : 1); n++) {
    browsers.push(await chromium.launch({
      channel: process.env.BROWSER_CHANNEL || "chrome",
    }));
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
  const invite = await post(path+"/shares",owner_token,{role:"editor"})
  const tokens = [owner_token, editor_token]
  for(let i=2;i<6;i++){
    const {token}=await post("/auth/register","",{name:"Writer "+i,email:crypto.randomUUID()+"@example.org",password:crypto.randomUUID()})
    await post("/join",token,{token:invite.token})
    tokens.push(token)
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
  console.log("6 independent contexts online in", browsers.length, "browser processes");
  await Promise.all(tabs.map(t => expect(t.locator(".people")).toHaveText(/\+1$/, {timeout: 10000})))
  console.log("presence converged across all six accounts")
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
  await page.screenshot({ path: "test-results/board.png" });
  await page.context().setOffline(true);
  await page.evaluate(() => dispatchEvent(new Event("offline")));
  await expect(page.locator(".status")).toHaveText("Offline");
  await write(page, 6);
  assert(!(await texts()).includes("browser-6"));
  await post(
    path + "/objects/" + live,
    editor_token,
    { text: "from online editor" },
    "PATCH",
  );
  await page.context().setOffline(false);
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await expect
    .poll(texts, { timeout: 10000 })
    .toEqual(
      [
        "from PATCH",
        "from online editor",
        ...Array.from({ length: 7 }, (_, i) => "browser-" + i),
      ].sort(),
    );
  console.log("offline merge passed");
  const { id: vid } = await post(path + "/versions", owner_token, {
    name: "Checkpoint",
  });
  await post(path + "/objects", editor_token, {
    ...newObject,
    text: "temporary",
  });
  await post(path + "/versions/" + vid + "/restore", owner_token, {});
  await expect.poll(texts).not.toContain("temporary");
  await Promise.all(
    tabs.map((t) =>
      expect(t.locator(".recovery")).toBeVisible({ timeout: 12000 }),
    ),
  );
  console.log("all browsers entered restored generation");
  assert.deepEqual(errors, []);
} finally {
  await Promise.all(browsers.map((browser) => browser.close()));
}
