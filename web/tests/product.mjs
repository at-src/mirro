import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
const base = process.env.BASE_URL || "http://127.0.0.1:4173";
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL || "chrome",
});
const owner = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const guest = await browser.newPage();
const errors = [];
for (const page of [owner, guest]) {
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(15000);
}
const button = (p, name) => p.getByRole("button", { name, exact: true });
async function register(page, name) {
  const email = crypto.randomUUID() + "@example.org";
  const password = crypto.randomUUID();
  await button(page, "Create account").click();
  await page.getByLabel("Full name").fill(name);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await button(page, "Create account").click();
  return { email, password };
}
try {
  await owner.goto(base);
  await owner.screenshot({ path: "test-results/auth.png" });
  const redundant = [];
  const track = (request) => {
    if (request.isNavigationRequest() || new URL(request.url()).pathname === "/api/me")
      redundant.push(new URL(request.url()).pathname);
  };
  owner.on("request", track);
  const account = await register(owner, "Morgan");
  await button(owner, "New board").waitFor();
  owner.off("request", track);
  assert.deepEqual(redundant, []);
  const logout = button(owner, "Log out");
  await logout.hover();
  await expect(logout.locator("span")).toBeVisible();
  await owner.mouse.move(0, 0);
  await expect(logout.locator("span")).toBeHidden();
  await logout.click();
  await owner.getByLabel("Email").fill(account.email);
  await owner.getByLabel("Password").fill(account.password);
  owner.on("request", track);
  await button(owner, "Sign in").click();
  await owner.locator(".sidebar .tile").first().waitFor();
  owner.off("request", track);
  assert.deepEqual(redundant, []);
  console.log("Registration and login opened the workspace without reloading or fetching /me again");
  await owner.screenshot({ path: "test-results/dashboard.png" });
  await owner.getByText("Retrospective", { exact: true }).click();
  await button(owner, "Create board").click();
  await owner.locator(".mc-root").waitFor();
  await owner.waitForFunction(
    () =>
      Number(document.querySelector(".mc-root")?.dataset.renderedObjects) > 0,
  );
  await owner.screenshot({ path: "test-results/template.png" });
  await button(owner, "Share").click();
  await owner.getByLabel("Role", { exact: true }).selectOption("commenter");
  await button(owner, "Create and copy link").click();
  const link = await owner.getByLabel("Share link").inputValue();
  await button(owner, "Close").click();
  await guest.goto(link);
  await register(guest, "Alex");
  await guest.locator(".mc-root").waitFor();
  await expect(button(guest, "Sticky note")).toHaveCount(0);
  const id = owner.url().split("/").pop();
  const objects = await owner.evaluate(
    async (id) =>
      (
        await (
          await fetch("/api/boards/" + id + "/objects", {
            headers: { authorization: "Bearer " + localStorage.token },
          })
        ).json()
      ).objects,
    id,
  );
  assert(objects.length);
  await guest.goto(base + "/board/" + id + "?thread=" + objects[0].id);
  await guest.locator("textarea").fill("@Morgan Looks great");
  await button(guest, "Post").click();
  await expect(guest.getByText("@Morgan Looks great")).toBeVisible();
  await expect(owner.locator(".bell i")).toBeVisible({ timeout: 12000 });
  await button(owner, "Notifications").click();
  await owner.locator(".inboxItem").first().click();
  await button(owner, "Reply").click();
  await owner.locator(".composer textarea").fill("Thanks!");
  await button(owner, "Post").click();
  await expect(guest.getByText("Thanks!")).toBeVisible({ timeout: 8000 });
  console.log(
    "Registered two users, template, share link, commenter permissions, mention, notification and reply passed",
  );
  await owner.evaluate(() => navigator.serviceWorker.ready);
  await owner.context().setOffline(true);
  await owner.reload({ waitUntil: "domcontentloaded" });
  await owner.locator(".mc-root").waitFor();
  await expect(owner.locator(".mc-root")).toHaveAttribute(
    "data-rendered-objects",
    String(objects.length),
  );
  console.log("Offline reload passed", objects.length, "objects");
  assert.deepEqual(errors, []);
} catch (e) {
  console.log(
    "Owner",
    (await owner.locator("body").innerText()).slice(-500),
    "Guest",
    (await guest.locator("body").innerText()).slice(-500),
    errors,
  );
  throw e;
} finally {
  await browser.close();
}
