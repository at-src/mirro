// The evaluator talks only to the public HTTP and WebSocket interfaces.
// Optional fault directives are consumed by the isolated release supervisor.
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import * as Y from "yjs";
import WebSocket from "ws";
import { WebsocketProvider } from "y-websocket";
const base = process.env.BASE_URL || "http://127.0.0.1:18170";
const socketOrigin = process.env.WS_ORIGIN || base.replace(/^http/, "ws");
const faults = process.argv.includes("--faults");
const control = faults ? createInterface({ input: process.stdin }) : null;
const clients = [];
const deadline = setTimeout(() => {
  console.error("Evaluation stalled");
  process.exit(2);
}, 240000);
async function command(name) {
  const ready = new Promise((resolve) => control.once("line", resolve));
  console.log("lab:" + name);
  assert.equal(await ready, "ok");
}
async function http(method, path, token, data, expected = 200) {
  const response = await fetch(base + "/api" + path, {
    method,
    signal: AbortSignal.timeout(22000),
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify(data),
  });
  const body = await response.json().catch(() => null);
  assert.equal(
    response.status,
    expected,
    method +
      " " +
      path +
      " HTTP " +
      response.status +
      " " +
      (body?.detail || ""),
  );
  return body;
}
async function until(check, label, ms = 18000) {
  const end = performance.now() + ms;
  while (!(await check())) {
    if (performance.now() > end) throw Error("Timed out: " + label);
    await sleep(25);
  }
}
function connect(board, token, generation = 1) {
  const doc = new Y.Doc(),
    objects = doc.getMap("objects");
  const ws = new WebsocketProvider(
    socketOrigin + "/ws",
    board,
    doc,
    {
      params: { token, generation: String(generation) },
      WebSocketPolyfill: WebSocket,
      disableBc: true,
      maxBackoffTime: 1500,
    },
  );
  const client = { doc, objects, ws, closeCode: null };
  ws.on("connection-close", (e) => {
    client.closeCode = e?.code;
    if ([4403, 4409].includes(e?.code)) ws.shouldConnect = false;
  });
  clients.push(client);
  return client;
}
const sorted = (objects) =>
  [...objects].sort((a, b) => a.id.localeCompare(b.id));
function visible(client) {
  return sorted(Object.values(client.objects.toJSON()));
}
function add(c, id, text) {
  const object = new Y.Map();
  c.doc.transact(() => {
    c.objects.set(id, object);
    for (const [key, v] of Object.entries({
      id,
      type: "sticky",
      x: 4,
      y: 5,
      w: 160,
      h: 160,
      text: new Y.Text(text),
    }))
      object.set(key, v);
  });
}
function latency(name, numbers) {
  const sorted = [...numbers].sort((a, b) => a - b);
  const q = (p) => +sorted[Math.ceil(sorted.length * p) - 1].toFixed(2);
  console.log(name, {
    n: sorted.length,
    p50: q(0.5),
    p95: q(0.95),
    p99: q(0.99),
  });
}
async function run() {
  const session = await http("POST", "/eval/session");
  assert.equal(
    (await fetch(base + "/internal/boards/private/access")).status,
    404,
  );
  assert.deepEqual(
    Object.keys(session).sort(),
    [
      "board_id",
      "owner_token",
      "editor_token",
      "commenter_token",
      "viewer_token",
    ].sort(),
  );
  const {
    board_id: board,
    owner_token: owner,
    editor_token: editor,
    commenter_token: commenter,
    viewer_token: viewer,
  } = session;
  assert.equal(new Set([owner, editor, commenter, viewer]).size, 4);
  const prefix = "/boards/" + board;
  const req = (method, path, token, data, status) =>
    http(method, prefix + path, token, data, status);
  const list = async () => {
    const body = await req("GET", "/objects", viewer);
    assert.deepEqual(Object.keys(body), ["objects"]);
    return sorted(body.objects);
  };
  await req("GET", "/objects", undefined, undefined, 401);
  await req("GET", "/objects", "invalid", undefined, 401);
  const item = { type: "sticky", text: "hello", x: 1, y: 2, w: 140, h: 160 };
  const { id } = await req("POST", "/objects", owner, item);
  assert.equal(typeof id, "string");
  for (const token of [viewer, commenter]) {
    await req("POST", "/objects", token, item, 403);
    await req("PATCH", "/objects/" + id, token, { x: 99 }, 403);
    await req("POST", "/jobs", token, { kind: "summary" }, 403);
    const c = connect(board, token);
    await until(() => c.ws.synced, "reader sync");
    c.objects.get(id).set("x", 99);
    await until(() => c.closeCode === 4403, "read-only rejection");
    c.ws.destroy();
    c.doc.destroy();
    clients.pop();
  }
  assert.equal((await list())[0].x, 1);
  await req("POST", "/comments", viewer, { object_id: id, text: "no" }, 403);
  await req("POST", "/comments", commenter, {
    object_id: id,
    text: "@Owner Please review",
  });
  assert(
    (await http("GET", "/notifications", owner)).notifications.some(
      (n) => n.object_id === id,
    ),
  );
  const stranger = await http("POST", "/eval/session");
  await req("GET", "/objects", stranger.owner_token, undefined, 403);
  for (const token of ["invalid", stranger.owner_token]) {
    const denied = connect(board, token);
    await until(() => denied.closeCode === 4403, "socket access denied");
    assert.equal(denied.objects.size, 0);
    denied.ws.destroy();
    denied.doc.destroy();
    clients.pop();
  }
  const active = connect(board, editor);
  await until(() => active.ws.synced, "editor before downgrade");
  const member = "/members/" + (await http("GET", "/me", editor)).id;
  await req("PATCH", member, owner, { role: "viewer" });
  active.objects.get(id).set("x", 777);
  await until(
    () => active.closeCode === 4403,
    "live downgrade rejected on next write",
  );
  assert.equal((await list())[0].x, 1);
  await req("PATCH", "/objects/" + id, editor, { x: 777 }, 403);
  active.ws.destroy();
  active.doc.destroy();
  clients.pop();
  await req("PATCH", member, owner, { role: "editor" });
  console.log(
    "PASS exact session response, four roles, HTTP, socket denial and notifications",
  );
  const invite = await req("POST", "/shares", owner, { role: "editor" });
  const writers = [owner, editor];
  for (let i = 2; i < 10; i++) {
    const { token } = await http("POST", "/auth/register", null, {
      name: "Editor " + i,
      email: crypto.randomUUID() + "@example.org",
      password: crypto.randomUUID(),
    });
    await http("POST", "/join", token, { token: invite.token });
    writers.push(token);
  }
  const peers = writers.map((t) => connect(board, t));
  await until(() => peers.every((p) => p.ws.synced), "ten writers connected");
  const types = ["sticky", "rect", "ellipse", "text", "connector", "frame"];
  const acknowledged = new Map();
  const created = performance.now();
  await Promise.all(
    peers.map(async (c, i) => {
      for (let j = 0; j < 15; j++) {
        const data = {
          ...item,
          type: types[(i + j) % 6],
          x: i * 200,
          y: j * 200,
          text: i + "-" + j,
        };
        const result = await req("POST", "/objects", writers[i], data);
        assert.deepEqual(Object.keys(result), ["id"]);
        acknowledged.set(result.id, { ...data, id: result.id });
      }
    }),
  );
  console.log(
    "150 acknowledged REST writes/second",
    Math.round(150000 / (performance.now() - created)),
  );
  assert.equal(acknowledged.size, 150);
  for (const obj of await list())
    if (obj.id !== id) assert.deepEqual(obj, acknowledged.get(obj.id));
  const edits = { x: 93, y: 84, w: 110, h: 82, text: "hello cloud" };
  await Promise.all(
    Object.entries(edits).map(([k, v], i) =>
      req("PATCH", "/objects/" + id, writers[i], { [k]: v }),
    ),
  );
  await until(
    () =>
      peers.every(
        (p) =>
          p.objects.size === 151 &&
          p.objects.get(id).get("text").toString() === "hello cloud",
      ),
    "REST to every socket",
  );
  await until(
    () =>
      peers.every((p) =>
        Object.entries(edits).every(
          ([k, v]) => p.objects.get(id).toJSON()[k] === v,
        ),
      ),
    "disjoint patches",
  );
  for (const c of peers.slice(0, 5)) c.ws.disconnect();
  peers.forEach((c, i) => {
    // All peers write the same scalar. No choice of winner is prescribed,
    // but each replica must converge on a value from one of these writes.
    c.objects.get(id).set("y", 1000 + i);
    c.objects.get(id).get("text").insert(0, String(i));
    add(c, "client-" + i, "parallel-" + i);
  });
  for (const c of peers.slice(0, 5).reverse()) c.ws.connect();
  await until(
    () =>
      peers.every(
        (c) =>
          c.objects.size === 161 && c.objects.get(id).get("text").length === 21,
      ),
    "offline edits converged",
  );
  const merged = await list();
  assert.equal(merged.length, 161);
  const winner = merged.find((o) => o.id === id).y;
  assert(Number.isInteger(winner) && winner >= 1000 && winner < 1010);
  await until(
    () => peers.every((c) => c.objects.get(id).get("y") === winner),
    "concurrent scalar resolution",
  );
  assert.equal(
    merged
      .find((o) => o.id === id)
      .text.slice(0, 10)
      .split("")
      .sort()
      .join(""),
    "0123456789",
  );
  for (const c of peers) assert.deepEqual(visible(c), merged);
  console.log(
    "PASS simultaneous writes and 10-editor convergence, 5 offline branches and snapshot rollover",
  );
  const samples = [];
  for (let i = 0; i < 50; i++) {
    const target = peers[(i + 1) % 10].objects.get(id);
    const start = performance.now();
    const observed = new Promise((resolve) => {
      function check() {
        if (target.get("x") === 100 + i) {
          target.unobserve(check);
          resolve();
        }
      }
      target.observe(check);
    });
    peers[i % 10].objects.get(id).set("x", 100 + i);
    await observed;
    samples.push(performance.now() - start);
  }
  latency("socket edit to neighbor observation ms", samples);
  let baseline = await list();
  if (faults) {
    const marker = async (label) => {
      const data = { ...item, text: label };
      const result = await req("POST", "/objects", owner, data);
      baseline = sorted([...baseline, { ...data, id: result.id }]);
      return result.id;
    };
    const verify = async () => {
      await until(
        () =>
          peers.every((c) => c.ws.synced && c.objects.size === baseline.length),
        "surviving clients reconcile",
        30000,
      );
      assert.deepEqual(await list(), baseline);
      for (const p of peers) assert.deepEqual(visible(p), baseline);
    };
    await command("redis-down");
    await marker("without pubsub");
    await verify();
    await command("redis-up");
    await marker("before primary loss");
    await command("rt1");
    await marker("secondary only");
    await verify();
    await command("up1");
    await command("rt2");
    await marker("primary only");
    await verify();
    // Discard both process caches and restart the dedicated DB.
    await command("rt1");
    const unavailable = await fetch(
      base + "/ws/offline?token=redaction-check",
      { signal: AbortSignal.timeout(12000) },
    );
    assert([502, 503, 504].includes(unavailable.status));
    await command("postgres-restart");
    await command("up1");
    await command("up2");
    await verify();
    console.log(
      "PASS acknowledged writes across Redis outage, single-replica failover and full store restart",
    );
  }
  const version = await req("POST", "/versions", owner, {
    name: "safe checkpoint",
  });
  const history = (await req("GET", "/versions", viewer)).versions;
  assert(history.some((v) => v.name === "Automatic checkpoint"));
  const preview = await req("GET", "/versions/" + version.id, viewer);
  assert.deepEqual(sorted(preview.objects), baseline);
  const old = peers[0];
  for (const c of peers) c.closeCode = null;
  old.ws.disconnect();
  add(old, "stale", "do not resurrect");
  await req("POST", "/objects", editor, { ...item, text: "transient" });
  await req("POST", "/versions/" + version.id + "/restore", editor, {}, 403);
  const { generation } = await req(
    "POST",
    "/versions/" + version.id + "/restore",
    owner,
    {},
  );
  assert.equal(generation, 2);
  old.ws.connect();
  await until(
    () => peers.every((p) => p.closeCode === 4409),
    "all stale generations refused",
  );
  for (const { ws, doc } of clients.splice(0)) {
    ws.destroy();
    doc.destroy();
  }
  const current = connect(board, owner, generation);
  await until(() => current.ws.synced, "restored connection");
  assert.deepEqual(visible(current), baseline);
  assert.deepEqual(await list(), baseline);
  console.log(
    "PASS generation isolation, owner restore and stale client exclusion",
  );
}
try {
  await run();
} finally {
  clearTimeout(deadline);
  for (const { ws, doc } of clients) {
    ws.destroy();
    doc.destroy();
  }
  control?.close();
  process.stdin.unref?.();
}
