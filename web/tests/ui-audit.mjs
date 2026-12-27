// Use a disposable assessment-enabled origin. No provider requests are made.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";

const base = process.env.BASE_URL || "http://127.0.0.1:18170";
const result = await fetch(base + "/api/eval/session", { method: "POST" });
assert.equal(result.status, 200);
const { board_id, editor_token, owner_token, commenter_token, viewer_token } = await result.json();
const boardPath = "/boards/" + board_id;
async function api(path, method = "GET", data, token = owner_token) {
  const response = await fetch(base + "/api" + path, {
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    method,
    body: JSON.stringify(data),
  });
  assert.equal(response.status, 200);
  return response.json();
}
const editor = await api("/me", "GET", undefined, editor_token);
const role = (role) =>
  api(boardPath + "/members/" + editor.id, "PATCH", { role });
const objects = async () => (await api(boardPath + "/objects")).objects;
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL || "chrome",
});
try {
  for (const [roleName, session] of Object.entries({
    owner: owner_token, editor: editor_token, commenter: commenter_token, viewer: viewer_token,
  })) {
    const dashboard = await browser.newPage();
    await dashboard.addInitScript(t => sessionStorage.setItem("token",t),session);
    await dashboard.goto(base);
    await expect(dashboard.locator(".boardRole")).toHaveText(roleName);
    const options = dashboard.getByRole("button", { name: "Board options for Evaluation board" });
    if (roleName === "viewer" || roleName === "commenter") {
      await expect(options).toHaveCount(0);
    } else {
      await options.click();
      await expect(dashboard.getByRole("button",{name:"Rename board"})).toBeVisible();
      await expect(dashboard.getByRole("button",{name:"Delete board"})).toHaveCount(roleName === "owner" ? 1 : 0);
    }
    await dashboard.close();
  }
  console.log("PASS dashboard actions for all four board roles");
  const page = await browser.newPage({
    viewport: { width: 1200, height: 780 },
  });
  await page.addInitScript(() => {
    // HTTP previews expose getRandomValues even when randomUUID is missing.
    Object.defineProperty(crypto, "randomUUID", { value: undefined });
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.name));
  const connected = async () => {
    await expect(page.locator(".status")).toHaveAttribute(
      "title",
      "Connected",
      { timeout: 20000 },
    );
  };
  const count = (n) =>
    expect(page.locator(".mc-root")).toHaveAttribute(
      "data-rendered-objects",
      String(n),
      { timeout: 12000 },
    );
  await page.goto(base + "/board/" + board_id + "#token=" + editor_token);
  await connected();
  const name = page.getByLabel("Board name");
  const original = await name.inputValue();
  for (const value of ["Revised name", original]) {
    await name.fill(value);
    await name.press("Enter");
    await expect.poll(async () => (await api(boardPath)).name).toBe(value);
  }
  console.log("PASS rename board twice including original name");

  // Simulate permission granted followed by a recorder initialization failure.
  await page.evaluate(() => {
    window.micStopped = false;
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: async () => ({
          getTracks: () => [
            {
              stop: () => {
                window.micStopped = true;
              },
            },
          ],
        }),
      },
    });
    window.MediaRecorder = class {
      constructor() {
        throw new Error("No recorder");
      }
    };
  });
  await page.getByRole("button", { name: "Voice to sticky" }).click();
  await page.getByRole("button", { name: "Start recording" }).click();
  await expect.poll(() => page.evaluate(() => window.micStopped)).toBe(true);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  console.log("PASS microphone tracks released after recorder failure");

  await page.context().setOffline(true);
  await page.evaluate(() => dispatchEvent(new Event("offline")));
  await expect(page.locator(".status")).toHaveText("Offline");
  await page.locator('[data-tool="sticky"]').click();
  await page.mouse.click(420, 330);
  const input = page.locator(".mc-editor");
  await expect(input).toHaveAttribute("maxlength", "100000");
  await input.fill("Offline draft");
  const wheel = (target) =>
    target.evaluate((node) =>
      node.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: 100,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
  assert.equal(
    await wheel(input),
    true,
    "Text box scroll intercepted by canvas",
  );
  await page.keyboard.press("Enter");
  await count(1);
  assert.equal(
    await wheel(page.locator(".mc-input")),
    false,
    "Canvas zoom missing",
  );
  await role("viewer");
  assert.deepEqual(await objects(), []);
  await page.context().setOffline(false);
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await expect(name).toHaveAttribute("readonly", "", { timeout: 20000 });
  await connected();
  await count(0);
  await expect(page.locator('[data-tool="sticky"]')).toHaveCount(0);
  const download = page.waitForEvent("download", { timeout: 10000 });
  await page.getByRole("button", { name: "Download previous copy" }).click();
  const copy = JSON.parse(
    await readFile(await (await download).path(), "utf8"),
  );
  assert.deepEqual(
    Object.values(copy).map((o) => o.text),
    ["Offline draft"],
  );
  await role("editor");
  await page.reload();
  await connected();
  await count(0);
  await page.locator('[data-tool="rect"]').click();
  await page.mouse.click(520, 415);
  await expect
    .poll(async () => (await objects()).map((o) => o.type))
    .toEqual(["rect"]);
  await count(1);
  await page.setViewportSize({ width: 375, height: 500 });
  assert.equal(
    await wheel(page.locator(".mc-tools")),
    true,
    "Toolbar scroll intercepted by canvas",
  );
  await expect(
    page.getByRole("button", { name: "Share", exact: true }),
  ).toBeInViewport();
  console.log(
    "PASS offline demotion and later re-grant kept rejected edits separate",
  );
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
