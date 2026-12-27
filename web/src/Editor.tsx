import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readVarString, readVarUint } from "lib0/decoding";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { IndexeddbPersistence } from "y-indexeddb";
import {
  ChevronDown,
  History,
  MessageSquare,
  Mic,
  Sparkles,
  Users,
  X,
  WifiOff,
  CloudCheck,
  CloudUpload,
} from "lucide-react";
import Canvas, { type CanvasHandle } from "./canvas";
import { randomId } from "./canvas/model";
import {
  api,
  ApiError,
  Avatar,
  dashboardPaths,
  ErrorBox,
  Logo,
  Modal,
  query,
  rememberBoard,
  refresh,
  report,
  toast,
  token,
  useData,
  type User,
  type Board,
} from "./core";
import { Inbox } from "./Dashboard";
import { Discussion, Sharing, Versions, Facilitator, Recorder } from "./Panels";
import type { Comment, UndoResult } from "./Panels";

type Meta = { board: Board; generation: number; updates?: string[] };
type CachedMeta = Meta & { partition?: string };
const writable = (board: Board) => ["owner", "editor"].includes(board.role);
const partitionOf = (meta: CachedMeta) =>
  meta.partition ?? String(meta.generation);

// Quarantine rejected drafts without deleting them. A later grant must never
// republish changes that were refused under an earlier permission.
function archive(key: string, partition: string) {
  localStorage.setItem(key + ":previous", partition);
  localStorage.removeItem(key);
}

type Props = {
  id: string;
  user: User;
  freshBlank: boolean;
  metadata: Promise<Meta | { error: unknown }>;
};
export default function Editor({ id, user, metadata, freshBlank }: Props) {
  const [meta, set] = useState<CachedMeta>();
  const [error, fail] = useState<unknown>();
  const key = "mirro:board:" + user.id + ":" + id;
  useEffect(() => {
    let closed = false;
    async function load() {
      try {
        const initial = await metadata;
        if (closed) return;
        if ("error" in initial) throw initial.error;
        const { board, generation } = initial;
        const old: CachedMeta | null = JSON.parse(
          localStorage.getItem(key) || "null",
        );
        let partition = String(generation);
        if (old) {
          const previous = partitionOf(old);
          if (old.generation !== generation) {
            localStorage.setItem(key + ":previous", previous);
          } else if (writable(old.board) && !writable(board)) {
            archive(key, previous);
            partition += ":" + randomId();
          } else partition = previous;
        } else if (localStorage.getItem(key + ":previous")) {
          partition += ":" + randomId();
        }
        const next = { board, generation, partition };
        localStorage.setItem(key, JSON.stringify(next));
        set({ ...next, updates: initial.updates });
      } catch (e) {
        if (closed) return;
        const local = localStorage.getItem(key);
        if (local && !(e instanceof ApiError)) set(JSON.parse(local));
        else {
          if (local && e instanceof ApiError && [403, 404].includes(e.status))
            archive(key, partitionOf(JSON.parse(local)));
          fail(e);
        }
      }
    }
    load();
    return () => {
      closed = true;
    };
  }, [metadata, key]);
  if (!meta)
    return (
      <div className="center">
        {error ? (
          <>
            <ErrorBox error={error} />
            <a href="/" data-route>Back to boards</a>
          </>
        ) : (
          "Opening board…"
        )}
      </div>
    );
  return (
    <Room {...meta} partition={partitionOf(meta)} user={user} cacheKey={key} freshBlank={freshBlank} />
  );
}
function Room({
  user,
  board,
  generation,
  updates,
  partition,
  cacheKey,
  freshBlank,
}: Meta & { user: User; cacheKey: string; partition: string; freshBlank: boolean }) {
  const prefix = "/boards/" + board.id;
  const handle = useRef<CanvasHandle>(null);
  const canEdit = writable(board);
  const canComment = board.role !== "viewer";
  const [name, rename] = useState(board.name);
  const savedName = useRef(board.name);
  const pendingRename = useRef(Promise.resolve());
  function saveName() {
    if (!canEdit) return;
    // Serialize rapid blurs and compare to the most recent confirmed name.
    pendingRename.current = pendingRename.current.then(async () => {
      try {
        if (name !== savedName.current) {
          const result = await api<Board>(prefix, { name }, "PATCH");
          rememberBoard(result);
          savedName.current = result.name;
        }
      } catch (error) {
        report(error);
      }
      rename((current) => (current === name ? savedName.current : current));
    });
  }
  const [online, setOnline] = useState(false);
  const [connecting, setConnecting] = useState(freshBlank && navigator.onLine);
  const [ready, setReady] = useState(false);
  const [thread, setThread] = useState(
    new URLSearchParams(location.search).get("thread") || "",
  );
  const [panel, open] = useState(thread ? "Comments" : "");
  const [target, setTarget] = useState(new URLSearchParams(location.search).get("comment") || "");
  const [selected, select] = useState<string[]>([]);
  const [preserved, highlight] = useState<string[]>([]);
  const seenUndo = useRef(new Map<string, number>());
  const onUndo = useCallback((result: UndoResult) => {
    // The initiating tab can receive the HTTP receipt and socket event in either order.
    const {operation_id, version = 1, kind, edited, linked, redo} = result;
    if ((seenUndo.current.get(operation_id) ?? -1) >= version) return;
    seenUndo.current.set(operation_id, version);
    let message = `AI ${kind === "cluster" ? "clustering" : kind} ${redo ? "restored" : "undone"}.`;
    if (edited.length) message += ` ${edited.length} manually edited ${edited.length === 1 ? "object was" : "objects were"} preserved.`;
    if (linked.length) message += ` Kept ${linked.length} connected ${linked.length === 1 ? "object" : "objects"} to preserve links.`;
    toast(message);
    highlight([...edited, ...linked]);
    if (canEdit) void refresh(prefix + "/ai");
  }, [prefix, canEdit]);
  useEffect(() => {
    if (!preserved.length) return;
    const timer = setTimeout(() => highlight([]), 2600);
    return () => clearTimeout(timer);
  }, [preserved]);
  const [menu, toggle] = useState(false);
  const [people, setPeople] = useState<(User & { color: string })[]>([]);
  const [rec, setRec] = useState(false);
  const [old, dismiss] = useState(localStorage.getItem(cacheKey + ":previous"));
  const [session, setSession] = useState<{
    doc: Y.Doc;
    provider: WebsocketProvider;
  }>();
  const { data } = useData<{ comments: Comment[] }>(prefix + "/comments", 2600);
  const counts = useMemo(() => {
    const result: Record<string, number> = {};
    for (const c of data?.comments || [])
      result[c.object_id] = (result[c.object_id] || 0) + 1;
    return result;
  }, [data]);
  useEffect(() => {
    const doc = new Y.Doc();
    // These are the same Yjs bytes as the socket sends. IndexedDB merges
    // local drafts and the socket requests any edits committed since this read.
    for (const encoded of updates ?? []) {
      Y.applyUpdate(doc, Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
    }
    const dbName = cacheKey + ":" + partition;
    // Check per room. Back/Forward may now reopen a board created after the
    // editor module loaded. Existing drafts must load before socket sync.
    const databases = indexedDB.databases?.().catch(() => undefined);
    const store = new IndexeddbPersistence(dbName, doc);
    const wsUrl =
      (import.meta.env.VITE_REALTIME_ORIGIN || location.origin.replace(/^http/, "ws")) +
      (import.meta.env.DEV && location.search.includes("replica=2")
        ? "/ws2"
        : "/ws");
    const provider = new WebsocketProvider(wsUrl, board.id, doc, {
      params: {
        undoNotices: "1",
        discussionNotices: "1",
        generation: String(generation),
        role: board.role,
        token: token(),
      },
      disableBc: true,
      connect: false,
      maxBackoffTime: 3500,
    });
    let closed = false;
    provider.messageHandlers[4] = (_, decoder) => {
      if (!closed) onUndo(JSON.parse(readVarString(decoder)));
    };
    provider.messageHandlers[5] = (_, decoder) => {
      if (closed) return;
      const flags = readVarUint(decoder);
      if (flags & 1) void refresh(prefix + "/comments");
      if (flags & 2) void refresh("/notifications");
    };
    const color = ["#694de7", "#21847b", "#cb476e", "#3371d9", "#c36620"][
      doc.clientID % 5
    ];
    provider.awareness.setLocalStateField("user", {
      id: user.id,
      name: user.name,
      color,
    });
    let lastPeople: (User & { color: string })[] | undefined;
    function presence() {
      const next = [...provider.awareness.getStates().values()]
        .map((s) => s.user)
        .filter((u) => u && typeof u.name === "string");
      // Pointer-only changes are rendered in PeerCursors, not the full board.
      if (lastPeople?.length === next.length && next.every((u,i) => {
        const prev = lastPeople![i];
        return prev.id === u.id && prev.name === u.name && prev.color === u.color;
      })) return;
      lastPeople = next;
      setPeople(next);
    }
    provider.awareness.on("change", presence);
    presence();
    provider.on("sync", (synced) => {
      setOnline(synced);
      if (synced) {
        setConnecting(false);
        setReady(true);
        if (canEdit) void refresh(prefix + "/ai");
        void refresh(prefix + "/comments");
        void refresh("/notifications");
      }
    });
    provider.on("status", ({ status }) => {
      if (status !== "connected") setOnline(false);
    });
    provider.on("connection-close", (event) => {
      if (!closed && event && [4409, 4403, 4401, 4400].includes(event.code)) {
        provider.shouldConnect = false;
        if (event.code === 4400) archive(cacheKey, partition);
        if (event.code === 4401) location.replace("/");
        else location.reload();
      }
    });
    function reconnect() {
      provider.disconnect();
      provider.connect();
    }
    function offline() {
      provider.disconnect();
      setConnecting(false);
      setOnline(false);
    }
    window.addEventListener("offline", offline);
    window.addEventListener("online", reconnect);
    let started = false;
    databases?.then((known) => {
      if (closed || store.synced || !navigator.onLine || !known) return;
      if (!known.some((entry) => entry.name === dbName)) {
        started = true;
        provider.connect();
      }
    });
    store.whenSynced.then(() => {
      if (closed) return;
      setSession({ doc, provider });
      // A newly created blank has no existing layout to wait for. Local edits
      // enter Yjs and IndexedDB while the socket completes its first sync.
      if (freshBlank || doc.getMap("objects").size || !navigator.onLine) setReady(true);
      if (!started && navigator.onLine) provider.connect();
    });
    const timeout = setTimeout(() => {
      if (!closed) {
        setConnecting(false);
        setReady(true);
      }
    }, 4500);
    return () => {
      closed = true;
      clearTimeout(timeout);
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", reconnect);
      provider.destroy();
      store.destroy();
      doc.destroy();
    };
  }, [
    cacheKey,
    onUndo,
    freshBlank,
    generation,
    updates,
    partition,
    board.id,
    board.role,
    user.id,
    user.name,
  ]);
  useEffect(() => {
    if (!ready || !session) return;
    window.dispatchEvent(new Event("mirro:canvas-ready"));
    // A direct board link may be the first page in this tab. Warm the return
    // trip only after the canvas has loaded, and never cache lists on disk.
    for (const path of dashboardPaths) {
      if (query.getQueryData([path]) === undefined)
        void query.prefetchQuery({queryKey:[path], queryFn: () => api(path)});
    }
    const key = "template:" + board.id;
    const preset = sessionStorage.getItem(key);
    const timer = setTimeout(() => {
      if (
        online &&
        canEdit &&
        (preset === "retro" || preset === "journey") &&
        handle.current
      ) {
        sessionStorage.removeItem(key);
        handle.current.template(preset);
      }
      if (thread) handle.current?.focus(thread);
    }, 150);
    return () => clearTimeout(timer);
  }, [ready, session, online, thread, board.id, canEdit]);
  async function recover() {
    const doc = new Y.Doc(),
      store = new IndexeddbPersistence(cacheKey + ":" + old, doc);
    await store.whenSynced;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob([JSON.stringify(doc.getMap("objects").toJSON())], {
        type: "application/json",
      }),
    );
    a.download = "mirro-before-restore.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    await store.destroy();
    doc.destroy();
  }
  function showComments(id: string, commentId = "") {
    setTarget(commentId);
    setThread(id);
    open("Comments");
    if (id) handle.current?.focus(id);
  }
  const side = panel && panel !== "Share";
  if (!session || !ready) return <div className="center">Syncing board…</div>;
  return (
    <main className="editor">
      <header className="top">
        <Logo />
        <input
          className="title"
          aria-label="Board name"
          value={name}
          readOnly={!canEdit}
          maxLength={120}
          onChange={(e) => rename(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          onBlur={saveName}
        />
        <button aria-label="Board menu" onClick={() => toggle(!menu)}>
          <ChevronDown />
        </button>
        {menu && (
          <>
            <div className="catch" onClick={() => toggle(false)} />
            <div className="drop" onClick={() => toggle(false)}>
              <a href="/" data-route>All boards</a>
              <button onClick={() => open("History")}>
                <History />
                Version history
              </button>
              {canEdit && (
                <>
                  <button onClick={() => handle.current?.template("retro")}>
                    Add retrospective
                  </button>
                  <button onClick={() => handle.current?.template("journey")}>
                    Add user journey
                  </button>
                </>
              )}
              {(["png", "svg", "pdf"] as const).map((f) => (
                <button key={f} onClick={() => handle.current?.exportAs(f)}>
                  Export {f.toUpperCase()}
                </button>
              ))}
              {board.role === "owner" && (
                <button
                  className="danger"
                  onClick={() => {
                    if (confirm("Delete this board and its content?"))
                      api(prefix, undefined, "DELETE")
                        .then(() => location.assign("/"))
                        .catch(report);
                  }}
                >
                  Delete board
                </button>
              )}
            </div>
          </>
        )}
        <span
          className={"status " + (online || connecting ? "" : "offline")}
          title={online ? "Connected" : connecting ? "Connecting" : "Offline · Changes stay on this device"}
        >
          {online ? <CloudCheck /> : connecting ? <CloudUpload /> : <WifiOff />}
          {!online && (connecting ? "Connecting…" : "Offline")}
        </span>
        {!canEdit && <small>{board.role}</small>}
        <div className="push row people">
          {people.slice(0, 5).map((p, i) => (
            <Avatar key={i} name={p.name} color={p.color} />
          ))}
          {people.length > 5 && "+" + (people.length - 5)}
        </div>
        <Inbox boardId={board.id} focus={showComments} />
        <button
          title="Comments"
          aria-label="Comments"
          className={panel === "Comments" ? "active" : ""}
          onClick={() =>
            panel === "Comments" ? open("") : showComments(selected[0] || "")
          }
        >
          <MessageSquare />
        </button>
        {canEdit && (
          <>
            <button
              title="Voice to sticky"
              aria-label="Voice to sticky"
              onClick={() => setRec(true)}
            >
              <Mic />
            </button>
            <button
              className="aiBtn"
              title="AI facilitator"
              onClick={() => open(panel === "Facilitator" ? "" : "Facilitator")}
            >
              <Sparkles />
              <span>Facilitator</span>
            </button>
          </>
        )}
        <button className="primary" onClick={() => open("Share")}>
          <Users />
          <span>Share</span>
        </button>
      </header>
      {old && (
        <div className="recovery row">
          Earlier local edits are kept separately from this board.
          <button onClick={recover}>Download previous copy</button>
          <button
            onClick={() => {
              dismiss(null);
              localStorage.removeItem(cacheKey + ":previous");
            }}
          >
            <X />
          </button>
        </div>
      )}
      <div className="boardbody">
        <div className="stage">
          <Canvas
            ref={handle}
            doc={session.doc}
            awareness={session.provider.awareness}
            online={online}
            canEdit={canEdit}
            canComment={canComment}
            onSelect={select}
            onComment={showComments}
            comments={counts}
            preserved={preserved}
          />
        </div>
        {side && (
          <aside className="panel">
            <header>
              <h2>{panel}</h2>
              <button aria-label="Close" onClick={() => open("")}>
                <X />
              </button>
            </header>
            {panel === "Comments" && (
              <Discussion
                target={target}
                prefix={prefix}
                comments={data?.comments || []}
                canComment={canComment}
                thread={thread}
                change={showComments}
                selected={selected[0]}
                pick={() => {
                  open("");
                  handle.current?.commentMode();
                }}
              />
            )}
            {panel === "History" && (
              <Versions prefix={prefix} role={board.role} />
            )}
            {panel === "Facilitator" && (
              <Facilitator
                prefix={prefix}
                selected={selected}
                doc={session.doc}
                onUndo={onUndo}
                lastTransition={id => seenUndo.current.get(id) ?? 0}
                fit={() => handle.current?.fit()}
                comments={() => showComments("")}
              />
            )}
          </aside>
        )}
      </div>
      {panel === "Share" && (
        <Modal title="Share board" close={() => open("")}>
          <Sharing prefix={prefix} owner={board.role === "owner"} />
        </Modal>
      )}
      {rec && (
        <Recorder
          prefix={prefix}
          insert={(text) => handle.current?.sticky(text)}
          close={() => setRec(false)}
        />
      )}
    </main>
  );
}
