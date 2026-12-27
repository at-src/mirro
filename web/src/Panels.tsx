import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { textLimit } from "./canvas/model";
import {
  AtSign,
  Link2,
  MessageSquarePlus,
  Mic,
  Redo2,
  Send,
  Sparkles,
  Square,
  Trash2,
  Undo2,
} from "lucide-react";
import {
  api,
  ApiError,
  Avatar,
  ErrorBox,
  Modal,
  query,
  refresh,
  report,
  Roles,
  toast,
  useData,
  type Member,
  type Role,
} from "./core";

type Base = { prefix: string };
export type Comment = {
  id: string;
  name: string;
  object_id: string;
  text: string;
  parent_id: string | null;
  created_at: string;
  ai: boolean;
};
export function Discussion({
  prefix,
  comments,
  target,
  canComment,
  thread,
  change,
  selected,
  pick,
}: Base & {
  comments: Comment[];
  target?: string;
  canComment: boolean;
  thread: string;
  change: (id: string) => void;
  selected?: string;
  pick: () => void;
}) {
  const [reply, setReply] = useState("");
  const [text, setText] = useState("");
  const [show, set] = useState(false);
  const [sending, setSending] = useState(false);
  const [picked, setPicked] = useState<Member[]>([]);
  const input = useRef<HTMLTextAreaElement>(null);
  const destination = useRef<HTMLDivElement>(null);
  const members = useData<{ members: Member[] }>(prefix + "/members");
  const list = comments.filter(
    (c) => (!thread || c.object_id === thread) && !c.parent_id,
  );
  useEffect(() => {
    if (
      reply &&
      !comments.some((c) => c.id === reply && c.object_id === thread)
    )
      setReply("");
  }, [thread, reply, comments]);
  const mention = text.match(/@([^@\n]*)$/);
  const targetLoaded = comments.some(c => c.id === target && c.object_id === thread);
  useEffect(() => {
    if (targetLoaded) destination.current?.scrollIntoView({block:"center"});
  }, [target, targetLoaded]);
  function comment(c: Comment) {
    return (
      <div key={c.id} className="comment" ref={c.id===target ? destination : undefined}>
        <div className="row">
          <Avatar name={c.ai ? "Facilitator" : c.name} />
          <b>{c.ai ? "AI Facilitator" : c.name}</b>
          <small className="push">
            {new Date(c.created_at).toLocaleDateString()}
          </small>
        </div>
        <p>{c.text}</p>
      </div>
    );
  }
  return (
    <>
      <div className="row">
        {thread && <button onClick={() => change("")}>All threads</button>}
        {canComment && (
          <button
            className="active"
            onClick={() =>
              selected && thread !== selected ? change(selected) : pick()
            }
          >
            <MessageSquarePlus />
            {selected && thread !== selected
              ? "Comment on selection"
              : "Pick object"}
          </button>
        )}
      </div>
      {!list.length && (
        <p>{thread ? "No comments on this object." : "No threads yet."}</p>
      )}
      {list.map((c) => (
        <div key={c.id} className="thread">
          {comment(c)}
          <div className="replies">
            {comments.filter((r) => r.parent_id === c.id).map(comment)}
          </div>
          <div className="row">
            {!thread && (
              <button className="link" onClick={() => change(c.object_id)}>
                View object
              </button>
            )}
            {canComment && (
              <button
                className="link"
                onClick={() => {
                  change(c.object_id);
                  setReply(c.id);
                }}
              >
                Reply
              </button>
            )}
          </div>
        </div>
      ))}
      {canComment && thread && (
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            if (sending || !text.trim()) return;
            setSending(true);
            api<Comment>(prefix + "/comments", {
              object_id: thread,
              text,
              parent_id: reply || undefined,
              mentions: picked.map(member=>member.id),
            }, "POST", crypto.getRandomValues(new Uint32Array(4)).join("-"))
              .then((created) => {
                setText("");
                setReply("");
                setPicked([]);
                set(false);
                query.setQueryData<{comments:Comment[]}>([prefix + "/comments"], current =>
                  current && !current.comments.some(c=>c.id===created.id)
                    ? {comments:[...current.comments,created]} : current);
              })
              .catch(report)
              .finally(()=>setSending(false));
          }}
        >
          {reply && (
            <button type="button" onClick={() => setReply("")}>
              Replying · Cancel
            </button>
          )}
          <textarea
            ref={input}
            disabled={sending}
            placeholder={reply ? "Write a reply…" : "Add a comment or @mention"}
            value={text}
            onChange={(e) => {
              const value=e.target.value;
              setText(value);
              set(false);
              setPicked(prev=>prev.filter(m=>{
                const name=m.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                return new RegExp("(^|\\s)@"+name+"(?![\\p{L}\\p{N}_])","u").test(value);
              }));
            }}
            required
          />
          {(mention || show) &&
            members.data?.members
              .filter((m) =>
                show || m.name
                  .toLowerCase()
                  .startsWith(mention?.[1].toLowerCase() || ""),
              )
              .map((m) => (
                <button
                  type="button"
                  key={m.id}
                  onClick={() => {
                    const before = show && !text.endsWith("@") ? text : text.slice(0,mention?.index);
                    const space = before && !/\s$/.test(before) ? " " : "";
                    setText(before + space + "@" + m.name + " ");
                    setPicked(prev=>[...prev.filter(other=>other.id!==m.id),m]);
                    set(false);
                    input.current?.focus();
                  }}
                >
                  @{m.name}
                </button>
              ))}
          <div className="row">
            <button type="button" title="Mention" onClick={() => set(!show)}>
              <AtSign />
            </button>
            <button className="primary push" disabled={sending || !text.trim()}>
              <Send />
              Post
            </button>
          </div>
        </form>
      )}
    </>
  );
}
type Share = { id: string; role: string; created_at: string; reusable: boolean };
type Shares = { shares: Share[] };
type Invite = {id: string; token: string; created_at: string};

async function saveInvite(path: string, role: string, current: Share | undefined, revoke: Share | undefined, checking: () => void) {
  const list = () => api<Shares>(path, undefined, "GET", undefined, AbortSignal.timeout(2500));
  const copy = (existing_id?: string) =>
    api<Invite>(path, {role, existing_id}, "POST", undefined, AbortSignal.timeout(3000));
  const remove = async (id: string) => {
    await api(path + "/" + id, undefined, "DELETE", undefined, AbortSignal.timeout(3000));
  };
  try {
    return revoke ? await remove(revoke.id) : await copy(current?.id);
  } catch (e) {
    if (e instanceof ApiError && e.status < 500) throw e;
    // A lost response does not tell us whether PostgreSQL committed the action.
    // Never create an invitation again on an ambiguous result.
    checking();
    const latest = await list();
    if (revoke) {
      if (!latest.shares.some(s => s.id === revoke.id)) return;
      try {
        await remove(revoke.id); // A replacement always has a different ID.
      } catch (retryError) {
        if ((await list()).shares.some(s => s.id === revoke.id)) throw retryError;
      }
      return;
    }
    const found = latest.shares.find(s => s.role === role && s.reusable);
    if (!found || (current && current.id !== found.id))
      throw new Error("Could not confirm this invitation. Check the current links and try again.");
    return copy(found.id);
  }
}

export function Sharing({ prefix, owner }: Base & { owner: boolean }) {
  const [role, setRole] = useState("editor");
  const [link, setLink] = useState<{ url: string; id?: string }>();
  const [pending, setPending] = useState("");
  const [error, setError] = useState<unknown>();
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);
  // A collaborator may join from another browser while the dialog is open.
  const members = useData<{ members: Member[] }>(prefix + "/members", 5000);
  const path = prefix + "/shares";
  const links = useData<Shares>(path, undefined, owner);
  const shares = owner ? links.data?.shares ?? [] : [];
  const current = shares.find(s => s.role === role && s.reusable);
  const visible = link && (!link.id || current?.id === link.id);
  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      toast("Link copied");
    } catch {
      toast("Select the link and copy it manually");
    }
  }
  async function changeLink(revoke?: Share) {
    if (pending) return;
    setPending(revoke?.id ?? "copy");
    setError(undefined);
    try {
      let added: Share | undefined;
      let url: string | undefined;
      const result = await saveInvite(path, role, current, revoke, () => setPending("checking"));
      if (result) {
        added = {id: result.id, role, created_at: result.created_at, reusable: true};
        url = location.origin + "/join/" + result.token;
      }
      // A slow list response must not undo a successful creation or revocation.
      // Keep invitation credentials out of the shared query cache.
      await query.cancelQueries({queryKey: [path]});
      query.setQueryData<Shares>([path], old => {
        const rest = (old?.shares ?? []).filter(s => s.id !== (revoke ?? added)?.id);
        return {shares: added ? [added, ...rest] : rest};
      });
      if (!open.current) return;
      if (added && url) {
        setLink({id: added.id, url});
        void copy(url);
      } else if (revoke) {
        if (link?.id === revoke?.id) setLink(undefined);
        void refresh(prefix + "/members");
        toast("Link revoked. Existing members keep their access.");
      }
    } catch (e) {
      setLink(undefined);
      setError(e instanceof TypeError || (e instanceof DOMException && e.name === "TimeoutError")
        ? new Error(revoke ? "Could not verify revocation. Treat this link as active until confirmed."
          : "Unable to verify the invitation. Check your connection and try again.") : e);
    } finally {
      setPending("");
      void refresh(path);
    }
  }
  function update(id: string, value?: string) {
    api(
      prefix + "/members/" + id,
      value ? { role: value } : undefined,
      value ? "PATCH" : "DELETE",
    )
      .then(() => refresh(prefix + "/members"))
      .catch(report);
  }
  return (
    <>
      <button
        className="outline wide"
        disabled={!!pending}
        onClick={() => {
          const url = location.origin + location.pathname;
          setLink({url});
          void copy(url);
        }}
      >
        <Link2 />
        Copy link for existing members
      </button>
      {owner && (
        <>
          <h3>Invite by link</h3>
          <div className="row">
            <Roles value={role} disabled={!!pending} change={v => {
              setRole(v);
              setLink(undefined);
              setError(undefined);
            }} />
            <button
              className="primary"
              disabled={!!pending}
              onClick={() => changeLink()}
            >
              {pending === "copy" ? (current ? "Copying…" : "Creating…")
                : current ? "Copy link" : "Create and copy link"}
            </button>
          </div>
          <small role="status">{pending === "checking" ? "Checking the current links…"
            : `Anyone with this link can join as ${role === "editor" ? "an" : "a"} ${role}.`}</small>
          <ErrorBox error={error || links.error} />
        </>
      )}
      {visible && (
        <label>
          {link.id ? "Invitation for " + role + " access" : "Existing members only"}
          <input
            aria-label="Share link"
            readOnly
            value={link.url}
            onFocus={(e) => e.target.select()}
          />
        </label>
      )}
      {shares.map((s) => (
        <div key={s.id} className="row sep">
          <small>
            {s.role} · {s.reusable ? "Active link" : "Earlier link · " + new Date(s.created_at).toLocaleString()}
          </small>
          <button
            className="danger push"
            disabled={!!pending}
            onClick={() => changeLink(s)}
          >
            {pending === s.id ? "Revoking…" : "Revoke"}
          </button>
        </div>
      ))}
      <h3>People with access</h3>
      {owner && <p><small>Revoking a link stops new joins. To remove someone who already joined, use the trash icon beside their name.</small></p>}
      <ErrorBox error={members.error} />
      {members.data?.members.map((m) => (
        <div className="row sep" key={m.id}>
          <Avatar name={m.name} />
          <b>{m.name}</b>
          <div className="push" />
          {owner && m.role !== "owner" ? (
            <>
              <Roles
                value={m.role}
                change={(v) => update(m.id, v)}
              />
              <button title="Remove" aria-label={"Remove " + m.name + " from board"} onClick={() => update(m.id)}>
                <Trash2 />
              </button>
            </>
          ) : (
            <small>{m.role}</small>
          )}
        </div>
      ))}
    </>
  );
}
type Item = {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  color?: string;
  type: string;
};
function Preview({ items }: { items: Item[] }) {
  const minX = Math.min(...items.map((o) => o.x), 0),
    minY = Math.min(...items.map((o) => o.y), 0);
  const w = Math.max(...items.map((o) => o.x + o.w), 1) - minX,
    h = Math.max(...items.map((o) => o.y + o.h), 1) - minY;
  return (
    <svg className="preview" viewBox={[minX, minY, w, h].join(" ")}>
      {items.map((o) =>
        o.type === "connector" ? (
          <line
            key={o.id}
            x1={o.x}
            y1={o.y}
            x2={o.x + o.w}
            y2={o.y + o.h}
            stroke="#666"
            strokeWidth="3"
          />
        ) : (
          <g key={o.id}>
            <rect
              x={o.x}
              y={o.y}
              width={o.w}
              height={o.h}
              rx={o.type === "ellipse" ? o.w / 2 : 4}
              fill={o.type === "frame" ? "none" : o.color || "#eee"}
              stroke="#aaa"
            />
            <text x={o.x + 4} y={o.y + 20}>
              {o.text?.slice(0, 30)}
            </text>
          </g>
        ),
      )}
    </svg>
  );
}
export function Versions({ prefix, role }: Base & { role: Role }) {
  const path = prefix + "/versions";
  const { data, error } = useData<{
    versions: { id: string; name: string; created_at: string }[];
  }>(path);
  const [name, set] = useState("");
  const [version, view] = useState("");
  const preview = useData<{ objects: Item[] }>(
    path + "/" + version,
    undefined,
    !!version,
  );
  return (
    <>
      {["editor", "owner"].includes(role) && (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            api(path, { name })
              .then(() => {
                set("");
                refresh(path);
              })
              .catch(report);
          }}
        >
          <input
            placeholder="Name this version"
            value={name}
            onChange={(e) => set(e.target.value)}
            required
          />
          <button className="primary">Save</button>
        </form>
      )}
      <ErrorBox error={error || preview.error} />
      {!data?.versions.length && <p>No versions saved yet.</p>}
      {data?.versions.map((v) => (
        <div className="thread" key={v.id}>
          <button onClick={() => view(v.id === version ? "" : v.id)}>
            {v.name}
          </button>
          <small>{new Date(v.created_at).toLocaleString()}</small>
          {version === v.id && preview.data && (
            <>
              <Preview items={preview.data.objects} />
              <small>{preview.data.objects.length} objects</small>
              {role === "owner" && (
                <button
                  className="outline wide"
                  onClick={() => {
                    if (confirm("Restore this version for everyone?"))
                      api(path + "/" + version + "/restore", {})
                        .then(() => location.reload())
                        .catch(report);
                  }}
                >
                  Restore version
                </button>
              )}
            </>
          )}
        </div>
      ))}
    </>
  );
}
type Job = {
  id: string;
  kind: string;
  status: string;
  progress: number;
  error?: string;
};
type Operation = {
  operation_id: string;
  version: number;
  undone: boolean;
  can_redo: boolean;
  kind: string;
  created_at?: string;
  object_ids: string[];
};
export type UndoResult = {
  operation_id: string;
  version: number;
  redo?: boolean;
  kind: "diagram" | "summary" | "cluster" | "edit";
  edited: string[];
  linked: string[];
};

// Job results are immutable. The editable text and presence of generated
// objects come from the current board, including local/offline deletions.
function useBoardResult(doc: Y.Doc, operation?: Operation) {
  const objects = doc.getMap<Y.Map<unknown>>("objects");
  const subscribe = useCallback((notify: () => void) => {
    objects.observeDeep(notify);
    return () => objects.unobserveDeep(notify);
  }, [objects]);
  return useSyncExternalStore(subscribe, () => {
    if (!operation || operation.undone) return null;
    const id = operation.object_ids?.find(id => objects.has(id));
    if (!id) return null;
    return operation.kind === "summary" ? String(objects.get(id)?.get("text") ?? "") : "";
  });
}
export function Facilitator({
  prefix,
  selected,
  doc,
  fit,
  comments,
  onUndo,
  lastTransition,
}: Base & {
  selected: string[];
  doc: Y.Doc;
  fit: () => void;
  comments: () => void;
  onUndo: (result: UndoResult) => void;
  lastTransition: (id: string) => number;
}) {
  const path = prefix + "/jobs";
  const [prompt, set] = useState("");
  const [id, track] = useState(sessionStorage.getItem(path) || "");
  const [sending, pending] = useState(false);
  const [done, finish] = useState(false);
  const { data: job, error } = useData<Job>(
    path + "/" + id,
    done ? undefined : 1100,
    !!id,
  );
  const ops = useData<{ operations: Operation[] }>(prefix + "/ai", 4000);
  // A socket receipt can beat the history refresh, including in cases
  // where all the objects survived and there was no document update.
  const stale = (op: Operation) => lastTransition(op.operation_id) > op.version;
  const latest = ops.data?.operations[0];
  const summary = useBoardResult(doc, latest && !stale(latest) ? latest : undefined);
  const [changing, setChanging] = useState(false);
  async function toggleEdit(op: Operation) {
    setChanging(true);
    try {
      const action = op.undone ? "redo" : "undo";
      const {undo} = await api<{undo?: UndoResult}>(prefix + "/ai/" + action, {
        operation_id: op.operation_id, version: op.version,
      });
      if (undo) onUndo(undo);
      else await refresh(prefix + "/ai");
    } catch (e) {
      report(e);
      await refresh(prefix + "/ai");
    } finally {
      setChanging(false);
    }
  }
  const sticky = selected.filter(
    (s) =>
      doc.getMap<Y.Map<unknown>>("objects").get(s)?.get("type") === "sticky",
  );
  const submitted = useRef("");
  useEffect(() => {
    if (job && ["completed", "failed"].includes(job.status)) {
      finish(true);
      if (job.status === "completed") {
        refresh(prefix + "/ai");
        refresh(prefix + "/comments");
        // Reopening the panel to undo an old job must not move the camera.
        if (submitted.current === job.id) {
          submitted.current = "";
          const timer = setTimeout(() => {
            if (!lastTransition(job.id)) fit();
          }, 350);
          return () => clearTimeout(timer);
        }
      }
    }
  }, [job?.id, job?.status]);
  async function run(kind: string) {
    pending(true);
    try {
      const requestKey = crypto.getRandomValues(new Uint32Array(4)).join("-");
      const created = await api<Job>(
        path,
        {
          kind,
          prompt: kind === "diagram" ? prompt : undefined,
          object_ids:
            kind === "cluster"
              ? sticky
              : kind === "critique" && selected.length
                ? selected
                : undefined,
        },
        "POST",
        requestKey,
      );
      sessionStorage.setItem(path, created.id);
      submitted.current = created.id;
      track(created.id);
      finish(false);
    } catch (e) {
      report(e);
    } finally {
      pending(false);
    }
  }
  const busy = sending || !!(id && !done && !error);
  // Keep local generation progress and critiques. Completed canvas results
  // follow shared history even when another collaborator submitted the job.
  const local = job && (job.status !== "completed" || job.kind === "critique");
  return (
    <>
      <h3>Text to diagram</h3>
      <textarea
        value={prompt}
        placeholder="Draw the architecture of a URL shortener…"
        onChange={(e) => set(e.target.value)}
      />
      <button
        disabled={!prompt.trim() || busy}
        className="primary wide"
        onClick={() => run("diagram")}
      >
        <Sparkles />
        Generate diagram
      </button>
      <h3>Work with this board</h3>
      <button
        className="outline wide"
        disabled={!sticky.length || busy}
        onClick={() => run("cluster")}
      >
        Cluster {sticky.length || "selected"} sticky notes
      </button>
      <button
        disabled={busy}
        className="outline wide"
        onClick={() => run("summary")}
      >
        Summarize and find action items
      </button>
      <button
        disabled={busy}
        className="outline wide"
        onClick={() => run("critique")}
      >
        Critique {selected.length ? "selection" : "system design"}
      </button>
      <ErrorBox error={error || job?.error || ops.error} />
      {local && (
        <div className="thread">
          <b>
            {job.kind} · {job.status}
          </b>
          <progress value={job.progress} max="100" />
          {job.status === "completed" && (
            <button className="link" onClick={comments}>View comments</button>
          )}
        </div>
      )}
      {!busy && summary !== null && latest && (
        <div className="thread">
          <b>{latest.kind} · completed</b>
          <progress value={100} max="100" />
          {summary && <p style={{whiteSpace:"pre-wrap"}}>{summary}</p>}
          <button className="link" onClick={fit}>Show on board</button>
        </div>
      )}
      {!!ops.data?.operations.length && <h3>Shared AI edits</h3>}
      {ops.data?.operations.map((o) => (
        <div className="thread row" key={o.operation_id}>
          <span>
            {o.kind ?? o.operation_id.slice(0, 6)}
            {o.undone && " · Undone"}
            {o.created_at && <small>{new Date(o.created_at).toLocaleTimeString()}</small>}
          </span>
          {(!o.undone || o.can_redo) && (
            <button
              className="outline push"
              disabled={changing || stale(o)}
              onClick={() => toggleEdit(o)}
            >
              {o.undone ? <><Redo2 />Redo AI edit</> : <><Undo2 />Undo AI edit</>}
            </button>
          )}
        </div>
      ))}
    </>
  );
}
export function Recorder({
  prefix,
  close,
  insert,
}: Base & { close: () => void; insert: (text: string) => void }) {
  const recorder = useRef<MediaRecorder | null>(null);
  const [state, set] = useState("Ready");
  const active = useRef(true);
  useEffect(
    () => () => {
      active.current = false;
      recorder.current?.stream.getTracks().forEach((t) => t.stop());
    },
    [],
  );
  async function start() {
    let stream: MediaStream | undefined;
    try {
      set("Requesting microphone…");
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!active.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const r = (recorder.current = new MediaRecorder(stream));
      r.ondataavailable = async (e) => {
        r.stream.getTracks().forEach((t) => t.stop());
        if (!active.current) return;
        set("Transcribing…");
        try {
          const data = new FormData();
          data.append(
            "file",
            e.data,
            r.mimeType.includes("mp4") ? "voice.mp4" : "voice.webm",
          );
          const result = await api<{ text: string }>(
            prefix + "/transcribe",
            data,
          );
          if (result.text.length > textLimit)
            throw new Error(
              "Transcription is too long for one sticky. Try a shorter recording.",
            );
          if (active.current) {
            insert(result.text);
            close();
          }
        } catch (e) {
          report(e);
          set("Ready");
        }
      };
      r.start();
      set("Recording");
    } catch (e) {
      // Permission may have been granted even when recorder initialization fails.
      stream?.getTracks().forEach((t) => t.stop());
      report(e);
      set("Ready");
    }
  }
  return (
    <Modal title="Voice to sticky" close={close}>
      <p>{state}</p>
      {state === "Ready" && (
        <button className="primary wide" onClick={start}>
          <Mic />
          Start recording
        </button>
      )}
      {state === "Recording" && (
        <button
          className="primary wide"
          onClick={() => recorder.current?.stop()}
        >
          <Square />
          Stop and add sticky
        </button>
      )}
    </Modal>
  );
}
