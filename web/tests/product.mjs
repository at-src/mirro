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
async function checkInvites(page) {
  const role = page.getByLabel("Role", { exact: true });
  const input = page.getByLabel("Share link");
  const revoke = button(page, "Revoke");
  const create = button(page, "Create and copy link");
  const copy = button(page, "Copy link");
  const apiPath = /\/api\/boards\/[^/]+\/shares(?:\/[^/]+)?$/;
  const posts = [];
  let release;
  let gate = new Promise(resolve => { release = resolve; });
  const delay = async route => {
    const method = route.request().method();
    if (method === "POST") posts.push(method);
    if (method !== "GET") await gate;
    await route.continue();
  };
  await page.route(apiPath, delay);
  await button(page, "Share").click();
  await create.dblclick();
  await expect(button(page, "Creating…")).toBeDisabled();
  await expect(role).toBeDisabled();
  release();
  await expect(revoke).toHaveCount(1);
  const first = await input.inputValue();
  assert.equal(posts.length, 1);
  await copy.click();
  await expect(copy).toBeEnabled();
  assert.ok(await input.inputValue() === first);
  await expect(revoke).toHaveCount(1);
  await button(page, "Close").click();
  await page.reload();
  await button(page, "Share").click();
  await copy.click();
  assert.ok(await input.inputValue() === first);
  gate = new Promise(resolve => { release = resolve; });
  await revoke.click();
  await expect(button(page, "Revoking…")).toBeDisabled();
  await expect(copy).toBeDisabled();
  release();
  await expect(page.getByText("editor · Active link", {exact:true})).toHaveCount(0);
  await expect(input).toHaveCount(0);
  await page.unroute(apiPath, delay);
  // Lose the first creation response after commit. The recovery POST
  // must copy the exact ID found by the follow-up read.
  let createdId;
  let retriedId;
  let releaseResponse;
  const responseGate = new Promise(resolve => { releaseResponse = resolve; });
  let deletes = 0;
  const drop = async route => {
    const req = route.request();
    if (req.method() === "POST") {
      if (createdId) retriedId = req.postDataJSON().existing_id;
      else {
        const res = await route.fetch();
        createdId = (await res.json()).id;
        await responseGate;
        return route.abort();
      }
    }
    if (req.method() === "DELETE") {
      deletes++;
      if (deletes === 1) return route.abort(); // request never arrived
      await route.fetch(); // commit succeeded, response never arrived
      return route.abort();
    }
    await route.continue();
  };
  await page.route(apiPath, drop);
  await create.click();
  await expect(input).toBeVisible({timeout:10000});
  releaseResponse();
  assert.ok(createdId && createdId === retriedId);
  await revoke.click();
  // The button temporarily reads "Revoking…". Wait for the actual row to leave.
  await expect(page.getByText("editor · Active link", {exact:true})).toHaveCount(0);
  await expect(input).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  assert.equal(deletes,2);
  await page.unroute(apiPath, drop);
  console.log("Recovered a lost creation response, dropped revoke and lost retry response");
  await create.click();
  assert.ok(await input.inputValue() !== first);
  await role.selectOption("commenter");
  await expect(input).toHaveCount(0);
  await create.click();
  const invite = await input.inputValue();
  await expect(revoke).toHaveCount(2);
  await button(page, "Close").click();
  console.log("Pending share actions, double-click, reuse after reload, revocation and separate roles passed");
  return invite;
}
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
async function checkBoardList(page) {
  const previous = page.getByText("Disposable board", {exact:true});
  const name = page.getByRole("dialog").getByLabel("Name", {exact:true});
  const actions = title => button(page, "Board options for " + title);
  // Even when the dashboard refresh hangs, returning from an open board
  // should show our existing list without a new document or identity request.
  let release;
  const gate = new Promise(resolve=>{ release=resolve; });
  const slow = async route => { await gate; await route.continue(); };
  const lists = /\/api\/(boards|workspaces)$/;
  const blocking = [];
  const track = req => {
    if (req.isNavigationRequest() || new URL(req.url()).pathname === "/api/me")
      blocking.push(new URL(req.url()).pathname);
  };
  page.on("request",track);
  await page.route(lists,slow);
  try {
    await page.locator(".top .logo").click();
    await expect(previous).toBeVisible({timeout:1800});
    await expect(page.locator(".boardName small")).toHaveText("Platform");
    await expect(button(page,"Platform")).toBeVisible();
  } finally {
    release();
    await page.unrouteAll({behavior:"wait"});
  }
  await previous.click();
  await expect(page.locator(".mc-root")).toHaveAttribute("data-rendered-objects","1");
  await button(page,"Board menu").click();
  await page.getByRole("link",{name:"All boards"}).click();
  await expect(previous).toBeVisible();
  page.off("request",track);
  assert.deepEqual(blocking,[]);
  await button(page,"Platform").click();
  await button(page,"New board").click();
  await name.fill("Zebra");
  await button(page,"Create board").click();
  await page.locator(".top .logo").click();
  await button(page,"Platform").click();
  const titles=page.locator(".boardName b");
  const sort=page.getByLabel("Sort boards");
  await expect(page.getByRole("heading",{name:"Boards (2)",exact:true})).toBeVisible();
  await sort.selectOption("created");
  await expect(titles).toHaveText(["Zebra","Disposable board"]);
  await actions("Disposable board").click();
  await button(page,"Rename board").click();
  await name.fill("   ");
  await button(page,"Save changes").click();
  assert.equal(await name.evaluate(el=>el.validity.valid),false);
  await name.fill(" Alpha ");
  await button(page,"Save changes").click();
  await expect(titles).toHaveText(["Zebra","Alpha"]);
  for(const order of ["updated","name"]) {
    await sort.selectOption(order);
    await expect(titles).toHaveText(["Alpha","Zebra"]);
  }
  const search=page.getByPlaceholder("Search boards");
  await search.fill("lPH");
  await expect(titles).toHaveText(["Alpha"]);
  await expect(page.getByRole("heading",{name:"Boards (1)",exact:true})).toBeVisible();
  await search.clear();
  await page.setViewportSize({width:360,height:740});
  // matchMedia changes are delivered asynchronously after the viewport resize.
  await expect(button(page,"Open workspaces")).toBeVisible();
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await actions("Zebra").click();
  await button(page,"Delete board").click();
  await expect(button(page,"Cancel")).toBeFocused();
  await button(page,"Cancel").click();
  await expect(titles).toHaveCount(2);
  await actions("Zebra").click();
  await button(page,"Delete board").click();
  await page.getByRole("dialog").getByRole("button",{name:"Delete board"}).click();
  await expect(titles).toHaveText(["Alpha"]);
  await page.setViewportSize({width:1440,height:900});
  await actions("Alpha").click();
  await button(page,"Rename board").click();
  await name.fill("Disposable board");
  await button(page,"Save changes").click();
  await button(page,"All boards").click();
  await expect(titles).toHaveText(["Disposable board"]);
  console.log("Delayed dashboard refresh, logo and menu navigation, board filters, sorting, rename and mobile deletion passed");
}
async function checkWorkspaces(page) {
  const heading = (name) => page.getByRole("heading", { name, exact: true });
  const options = (name) => button(page, "Workspace options for " + name);
  const dialog = page.getByRole("dialog");
  const name = dialog.getByLabel("Name", { exact: true });
  await button(page, "New workspace").click();
  await name.fill("Engineering");
  await button(page, "Create workspace").click();
  await expect(heading("Engineering")).toBeVisible();
  await expect(button(page, "Engineering")).toHaveAttribute("aria-pressed", "true");
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 740 });
  const open = button(page, "Open workspaces");
  const drawer = page.getByRole("dialog", { name: "Workspaces" });
  await open.click();
  await expect(button(page, "Engineering")).toHaveAttribute("aria-pressed", "true");
  await button(page, "All boards").click();
  await expect(drawer).toBeHidden();
  await expect(heading("All boards")).toBeVisible();
  await open.click();
  await button(page, "Engineering").click();
  await expect(drawer).toBeHidden();
  await expect(heading("Engineering")).toBeVisible();
  await open.click();
  await options("Engineering").click();
  await button(page, "Rename workspace").click();
  await expect(drawer).toBeHidden();
  await expect(name).toHaveValue("Engineering");
  await button(page, "Close").click();
  await open.click();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await page.setViewportSize(desktop);
  await expect(open).toBeHidden();
  console.log("Mobile workspace switching, rename dialog and Escape passed");
  await options("Engineering").click();
  await button(page, "Rename workspace").click();
  await expect(name).toHaveValue("Engineering");
  await name.fill("   ");
  await button(page, "Save changes").click();
  assert.equal(await name.evaluate((el) => el.validity.valid), false);
  await name.fill(" Platform ");
  await button(page, "Save changes").click();
  await expect(heading("Platform")).toBeVisible();
  await button(page, "New board").click();
  await name.fill("Disposable board");
  // A brand new blank board can accept local edits before the first sync.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.routeWebSocket(/\/ws\//, async socket => {
    await gate;
    socket.connectToServer();
  });
  const requests = [];
  const record = r => requests.push([r.method(), new URL(r.url()).pathname, r.isNavigationRequest()]);
  page.on("request", record);
  await button(page, "Create board").click();
  try {
    await expect(page.locator(".mc-root")).toBeVisible();
    await expect(page.locator(".status")).toHaveAttribute("title", "Connecting");
    await page.locator('[data-tool="sticky"]').click();
    await page.mouse.click(420, 330);
    await page.locator(".mc-editor").fill("Before sync");
    await page.keyboard.press("Enter");
  } finally {
    release();
    page.off("request", record);
  }
  assert.equal(requests.filter(([method, path]) => method === "POST" && path === "/api/boards").length, 1);
  assert(!requests.some(([,path,nav]) => nav || path === "/api/me"));
  await expect(page.locator(".status")).toHaveAttribute("title", "Connected", { timeout: 15000 });
  await expect.poll(() => page.evaluate(async () => {
    const response = await fetch("/api/boards/" + location.pathname.split("/").pop() + "/objects", {
      headers: { authorization: "Bearer " + localStorage.token },
    });
    return (await response.json()).objects.map(o => o.text);
  })).toEqual(["Before sync"]);
  await page.goBack();
  await expect(page.getByText("Disposable board", { exact: true })).toBeVisible();
  await page.goForward();
  await expect(page.locator(".mc-root")).toHaveAttribute("data-rendered-objects", "1");
  await checkBoardList(page);
  await expect(page.getByText("Disposable board", { exact: true })).toBeVisible();
  // Target an unselected workspace, then cancel without changing the filter.
  await options("Platform").click();
  await button(page, "Delete workspace").click();
  await expect(dialog).toContainText("Platform");
  await expect(dialog).toContainText("all its boards");
  await expect(button(page, "Cancel")).toBeFocused();
  await button(page, "Cancel").click();
  await expect(heading("All boards")).toBeVisible();
  await button(page, "Platform").click();
  await expect(page.getByText("Disposable board", { exact: true })).toBeVisible();
  await options("Platform").click();
  await button(page, "Delete workspace").click();
  await dialog.getByRole("button", { name: "Delete workspace" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(heading("All boards")).toBeVisible();
  await expect(options("Platform")).toHaveCount(0);
  await expect(page.getByText("Disposable board", { exact: true })).toHaveCount(0);
  await page.reload();
  await page.locator(".sidebar .tile").first().waitFor();
  await expect(page.locator(".workspaceRow")).toHaveCount(1);
  await expect(page.getByText("Your boards will appear here.", { exact: false })).toBeVisible();
  console.log("Workspace creation, rename, validation, cancellation and deletion passed");
}
try {
  // Cold visit with no cached scripts. Keep the app download blocked
  // until a user has filled and submitted the registration form.
  let resume;
  const stalled = new Promise(resolve => { resume = resolve; });
  const hold = async route => {
    if (route.request().resourceType() === "script") await stalled;
    await route.continue();
  };
  await owner.route("**/*",hold);
  await owner.goto(base,{waitUntil:"commit"});
  await expect(owner.getByLabel("Email")).toBeVisible();
  await expect(owner.locator(".auth")).toHaveCSS("display","grid");
  await owner.screenshot({ path: "test-results/auth.png" });
  const redundant = [];
  let registrations = 0;
  const track = (request) => {
    if (new URL(request.url()).pathname === "/api/auth/register") registrations++;
    if (request.isNavigationRequest() || new URL(request.url()).pathname === "/api/me")
      redundant.push(new URL(request.url()).pathname);
  };
  owner.on("request", track);
  const account = await register(owner, "Morgan");
  await expect(button(owner, "Connecting…")).toBeDisabled();
  assert.equal(registrations,0);
  resume();
  await button(owner, "New board").waitFor();
  await owner.unroute("**/*",hold);
  assert.equal(registrations,1);
  console.log("Cold form accepted early input and submitted exactly once after the app arrived");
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
  await checkWorkspaces(owner);
  await owner.getByText("Retrospective", { exact: true }).click();
  await button(owner, "Create board").click();
  await owner.locator(".mc-root").waitFor();
  await owner.waitForFunction(
    () =>
      Number(document.querySelector(".mc-root")?.dataset.renderedObjects) > 0,
  );
  await owner.screenshot({ path: "test-results/template.png" });
  const link = await checkInvites(owner);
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
  await button(owner, "Share").click();
  const commenterLink = owner.locator(".dialog .sep").filter({hasText:"commenter · Active link"});
  await commenterLink.getByRole("button",{name:"Revoke"}).click();
  await expect(commenterLink).toHaveCount(0);
  await expect(button(owner, "Remove Alex from board")).toBeVisible();
  const access = await guest.evaluate(async ({id, invite}) => {
    const headers = {Authorization:"Bearer "+localStorage.token, "Content-Type":"application/json"};
    const join = await fetch("/api/join", {method:"POST", headers, body:JSON.stringify({token:invite})});
    const board = await fetch("/api/boards/"+id, {headers});
    return [join.status, (await board.json()).role];
  }, {id, invite:link.split("/").pop()});
  assert.deepEqual(access,[404,"commenter"]);
  await button(owner, "Close").click();
  console.log("Revoked URL is invalid and prior membership remains visible");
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
