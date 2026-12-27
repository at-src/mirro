// Explicit opt-in only. Runs against localhost using synthetic data, never a personal board.
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import path from "node:path";
const tasks = new Set(process.argv.slice(2));
const fixture = process.env.MIRRO_PROVIDER_CHECK === "fixture";
if ((!fixture && process.env.MIRRO_PROVIDER_CHECK !== "yes") || !tasks.size)
  throw Error("Opt in to a paid provider run and specify test names");
const host = fixture ? "http://127.0.0.1:18170" : "http://127.0.0.1:5173";
const args = tasks.has("voice")
  ? [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      ...(fixture
        ? []
        : [
            "--use-file-for-fake-audio-capture=" +
              path.resolve(process.env.SAMPLE_WAV) +
              "%noloop",
          ]),
    ]
  : [];
const browser = await chromium.launch({ channel: "chrome", args });
const btn = (page, name) => page.getByRole("button", { name, exact: true });
const seed = [
  "Speed up database queries",
  "Cache lookup results",
  "Simplify the signup form",
  "Make signup accessible",
];
const errors = [];
async function scenario(test) {
  const [kind, variant] = test.split("-");
  const session = await (
    await fetch(host + "/api/eval/session", { method: "POST" })
  ).json();
  const url = "/api/boards/" + session.board_id;
  const req = async (suffix, body, method = body ? "POST" : "GET", role="editor") => {
    const r = await fetch(host + url + suffix, {
      method,
      headers: {
        authorization: "Bearer " + session[role+"_token"],
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    assert(r.ok, "Board HTTP " + r.status);
    return r.json();
  };
  const read = async () => (await req("/objects")).objects;
  const labels =
    kind === "critique"
      ? ["API server", "Single primary database"]
      : ["summary", "cluster"].includes(kind)
        ? fixture && kind === "cluster"
          ? seed.slice(0, 2)
          : seed
        : [];
  const ids = [];
  for (const [i, text] of labels.entries()) {
    ids.push(
      (
        await req("/objects", {
          type: kind === "critique" ? "rect" : "sticky",
          x: 120 + (i % 2) * 380,
          y: 110 + Math.floor(i / 2) * 220,
          w: 184,
          h: 168,
          text,
        })
      ).id,
    );
  }
  if (kind === "critique")
    await req("/objects", {
      type: "connector",
      x: 212,
      y: 194,
      w: 380,
      h: 0,
      from: ids[0],
      to: ids[1],
      text: "",
    });
  const states = new Set();
  const pages = await Promise.all(
    ["owner", "editor"].map(async (role, i) => {
      const p = await browser.newPage({
        permissions: ["microphone"],
        viewport: { width: 1440, height: 900 },
      });
      p.setDefaultTimeout(12000);
      p.on("pageerror", (e) => errors.push(e.name));
      p.on("response", async (r) => {
        if (r.url().includes(url + "/jobs") && r.ok()) {
          const job = await r.json().catch(() => null);
          if (job) states.add(job.status + " " + job.progress);
        }
      });
      await p.goto(
        host +
          "/board/" +
          session.board_id +
          (i ? "?replica=2" : "") +
          "#token=" +
          session[role + "_token"],
      );
      await expect(p.locator(".status")).toHaveAttribute("title", "Connected", {
        timeout: 30000,
      });
      return p;
    }),
  );
  const [a, b] = pages;
  const counts = async (n) =>
    Promise.all(
      pages.map((p) =>
        expect(p.locator(".mc-root")).toHaveAttribute(
          "data-rendered-objects",
          String(n),
          { timeout: 8000 },
        ),
      ),
    );
  try {
    const before = await read();
    await counts(before.length);
    if (kind === "voice") {
      await btn(a, "Voice to sticky").click();
      await btn(a, "Start recording").click();
      await btn(a, "Stop and add sticky").waitFor();
      await a.waitForTimeout(3400);
      const response = a.waitForResponse(
        (r) => r.url().endsWith("/transcribe"),
        { timeout: 75000 },
      );
      await btn(a, "Stop and add sticky").click();
      const r = await response;
      console.log("ASR HTTP", r.status());
      assert(r.ok(), "transcription failed");
      await counts(1);
      const [note] = await read();
      assert(
        note.type === "sticky" &&
          (fixture
            ? note.text === "Review cache policy"
            : /backup|database/i.test(note.text)),
      );
      console.log("Speech match", note.text.slice(0, 95));
      await btn(a, "Undo").click();
      await counts(0);
      return;
    }
    if (kind === "cluster") await a.keyboard.press("Control+a");
    await btn(a, "Facilitator").click();
    let firstJob, firstKey;
    if (fixture && kind === "cluster") {
      // The API accepted the job, but the gateway lost its response.
      await a.route(
        "**" + url + "/jobs",
        async (route) => {
          const sent = await route.fetch();
          firstJob = (await sent.json()).id;
          firstKey = route.request().headers()["idempotency-key"];
          await route.fulfill({ status: 503, body: "" });
        },
        { times: 1 },
      );
    }
    if (kind === "diagram")
      await a
        .locator(".panel textarea")
        .fill(
          "Draw the architecture of a URL shortener with a client, service, cache and database.",
        );
    const jobResponse = a.waitForResponse(
      (r) =>
        r.url().endsWith("/jobs") &&
        r.request().method() === "POST" &&
        !(firstJob && r.status() === 503),
    );
    await btn(
      a,
      {
        diagram: "Generate diagram",
        summary: "Summarize and find action items",
        cluster: "Cluster " + ids.length + " sticky notes",
        critique: "Critique system design",
      }[kind],
    ).click();
    const response = await jobResponse;
    assert(response.ok(), "submit HTTP " + response.status());
    const job = await response.json();
    if (fixture && kind === "cluster") {
      assert(firstKey && firstJob);
      assert.equal(response.request().headers()["idempotency-key"], firstKey);
      assert.equal(job.id, firstJob);
      console.log("PASS lost response retried with one durable job");
    }
    await a
      .locator(".panel .thread b")
      .filter({ hasText: /completed|failed/ })
      .waitFor({ timeout: 205000 });
    const end = await req("/jobs/" + job.id);
    console.log(kind, [...states].join(", "), end.status, end.error || "");
    assert.equal(end.status, "completed");
    if (fixture) {
      assert([...states].some(s => /^(processing|generating|applying) [1-9]\d?$/.test(s)),
        "No intermediate job progress observed by browser");
    }
    await expect(a.locator("progress")).toHaveAttribute("value", "100");
    const current = await read();
    await counts(current.length);
    if (kind === "critique") {
      const { comments } = await req("/comments");
      assert(
        comments.length &&
          comments.every(
            (c) => c.ai && current.some((o) => o.id === c.object_id),
          ),
      );
      await expect(b.locator(".mc-pin").first()).toBeVisible();
      await btn(a, "View comments").click();
      await expect(a.locator(".comment").first()).toBeVisible();
      console.log("Anchored comments", comments.length);
      return;
    }
    if (kind === "diagram") {
      const arrows = current.filter((o) => o.type === "connector");
      assert(
        arrows.length &&
          arrows.every(
            (o) =>
              current.some((x) => x.id === o.from) &&
              current.some((x) => x.id === o.to),
          ),
      );
      console.log(
        "Diagram",
        current.length - arrows.length,
        "nodes",
        arrows.length,
        "links",
      );
    }
    if (kind === "summary")
      assert(
        current.some(
          (o) => o.type === "text" && o.text.includes("Action items"),
        ),
      );
    if (kind === "cluster") {
      const frames = current.filter((o) => o.type === "frame");
      console.log(
        "Groups",
        frames.map((o) => o.text),
      );
      assert(
        frames.length >= (fixture ? 1 : 2) &&
          current
            .filter((o) => o.type === "sticky")
            .every((o) => frames.some((f) => f.id === o.frameId)),
      );
    }
    const subject =
      kind === "cluster"
        ? ids[0]
        : current.find(
            (o) =>
              !ids.includes(o.id) &&
              ["rect", "ellipse", "text"].includes(o.type),
          )?.id;
    assert(subject);
    const preserved = [];
    if (variant === "two") {
      const nodes = current.filter((o)=>["rect","ellipse"].includes(o.type)).sort((a,b)=>a.x-b.x);
      const [first, second] = nodes;
      const surface=await b.locator(".mc-input").boundingBox();
      const x=surface.x+92+first.x+first.w/2, y=surface.y+100+first.y+first.h/2;
      await b.mouse.move(x,y);
      await b.mouse.down();
      await b.mouse.move(x+52,y,{steps:6});
      await b.mouse.up();
      await expect.poll(async ()=>(await read()).find(o=>o.id===first.id)?.x).toBe(first.x+52);
      await req("/objects/"+second.id,{text:"Human clarification"},"PATCH","owner");
      preserved.push(first.id,second.id);
    } else if (variant !== "zero" && kind === "summary") {
      // The other user has not panned or zoomed. Edit the generated native
      // label with the regular canvas text tool before reversing the AI job.
      const object = current.find((o) => o.id === subject);
      const surface = b.locator(".mc-input");
      await surface.dblclick({
        position: { x: 92 + object.x + 28, y: 100 + object.y + 28 },
      });
      await b.locator(".mc-editor").fill("Human clarification");
      await b.keyboard.press("Enter");
      await expect
        .poll(async () => (await read()).find((o) => o.id === subject)?.text)
        .toBe("Human clarification");
      preserved.push(subject);
    } else if (variant !== "zero") {
      await req(
        "/objects/" + subject,
        { text: "Human clarification" },
        "PATCH",
      );
      preserved.push(subject);
    }
    await btn(b, "Facilitator").click();
    const undo = b.getByRole("button", { name: /Undo AI edit/ }).first();
    await undo.waitFor();
    await a.waitForTimeout(450);
    if (variant==="two") await btn(b,"Zoom out").click();
    const camera = p=>p.locator(".mc-root").evaluate(el=>[el.style.backgroundPosition,el.style.backgroundSize,
      ...[...el.querySelectorAll('.mc-outline')].map(n=>n.dataset.objectId)]);
    const prior=await Promise.all(pages.map(camera));
    const notices=[[],[]];
    for (const [i,p] of pages.entries()) {
      await p.exposeFunction("trackNotice",message=>notices[i].push(message));
      await p.evaluate(()=>window.addEventListener("notice",e=>window.trackNotice(e.detail)));
    }
    await undo.click();
    const expected = before.length + (kind === "cluster" ? 0 : preserved.length);
    const message="AI "+(kind==="cluster"?"clustering":kind)+" undone."+
      (preserved.length===0?"":preserved.length===1?" 1 manually edited object was preserved.":" 2 manually edited objects were preserved.");
    await Promise.all(pages.map(async (p,i)=>{
      await expect(p.locator(".notice")).toHaveText(message);
      const rings=p.locator("[data-preserved]");
      await expect(rings).toHaveCount(preserved.length);
      assert.deepEqual(await rings.evaluateAll(ns=>ns.map(n=>n.dataset.preserved).sort()),[...preserved].sort());
      assert.deepEqual(await camera(p),prior[i]);
      if (preserved.length) {
        await expect(rings.first()).toBeVisible();
        await expect(rings.first()).toHaveCSS("stroke-width","2.5px");
      }
      await expect(rings).toHaveCount(0,{timeout:4200});
      assert.deepEqual(notices[i],[message]);
    }));
    await counts(expected);
    const after = await read();
    if (variant==="two") {
      assert.equal(after.find(o=>o.id===preserved[0]).x,current.find(o=>o.id===preserved[0]).x+52);
      assert.equal(after.find(o=>o.id===preserved[1]).text,"Human clarification");
    } else if (variant!=="zero") assert(after.find((o) => o.id === subject)?.text === "Human clarification");
    if (kind === "summary" && variant!=="zero")
      assert(
        !after.find((o) => o.id === subject).frameId,
        "Removed frame still referenced",
      );
    if (kind === "cluster")
      assert(
        before.every((o) =>
          after.some((x) => x.id === o.id && x.x === o.x && x.y === o.y),
        ),
      );
    for (const item of before.filter(o=>!preserved.includes(o.id)))
      assert.deepEqual(after.find(o=>o.id===item.id),item);
    await Promise.all(pages.map(p=>p.reload()));
    await counts(expected);
    for (const p of pages) await expect(p.locator(".notice, [data-preserved]")).toHaveCount(0);
    assert.deepEqual(await read(),after);
    console.log("Verified both browsers and reload:", message);
  } finally {
    await Promise.all(pages.map((p) => p.close()));
  }
}
try {
  for (const kind of tasks) {
    try {
      await scenario(kind);
      console.log("PASS", kind);
    } catch (e) {
      console.error(
        "FAIL",
        kind,
        e.message.replace(/#token=[^\s]+/g, "").slice(0, 400),
      );
      process.exitCode = 1;
      break;
    }
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
