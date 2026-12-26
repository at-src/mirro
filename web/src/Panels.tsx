import { useEffect, useRef, useState } from "react";
import type * as Y from "yjs";
import { textLimit } from "./canvas/model";
import {
  AtSign,
  Link2,
  MessageSquarePlus,
  Mic,
  Send,
  Sparkles,
  Square,
  Trash2,
  Undo2,
} from "lucide-react";
import {
  api,
  Avatar,
  ErrorBox,
  Modal,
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
  canComment,
  thread,
  change,
  selected,
  pick,
}: Base & {
  comments: Comment[];
  canComment: boolean;
  thread: string;
  change: (id: string) => void;
  selected?: string;
  pick: () => void;
}) {
  const [reply, setReply] = useState("");
  const [text, setText] = useState("");
  const [show, set] = useState(false);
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
  function comment(c: Comment) {
    return (
      <div key={c.id} className="comment">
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
            api(prefix + "/comments", {
              object_id: thread,
              text,
              parent_id: reply || undefined,
            })
              .then(() => {
                setText("");
                setReply("");
                refresh(prefix + "/comments");
              })
              .catch(report);
          }}
        >
          {reply && (
            <button type="button" onClick={() => setReply("")}>
              Replying · Cancel
            </button>
          )}
          <textarea
            placeholder={reply ? "Write a reply…" : "Add a comment or @mention"}
            value={text}
            onChange={(e) => setText(e.target.value)}
            required
          />
          {(mention || show) &&
            members.data?.members
              .filter((m) =>
                m.name
                  .toLowerCase()
                  .startsWith(mention?.[1].toLowerCase() || ""),
              )
              .map((m) => (
                <button
                  type="button"
                  key={m.id}
                  onClick={() => {
                    setText(text.replace(/@[^@\n]*$/, "") + "@" + m.name + " ");
                    set(false);
                  }}
                >
                  @{m.name}
                </button>
              ))}
          <div className="row">
            <button type="button" title="Mention" onClick={() => set(!show)}>
              <AtSign />
            </button>
            <button className="primary push" disabled={!text.trim()}>
              <Send />
              Post
            </button>
          </div>
        </form>
      )}
    </>
  );
}
export function Sharing({ prefix, owner }: Base & { owner: boolean }) {
  const [role, setRole] = useState("editor");
  const [link, setLink] = useState("");
  const members = useData<{ members: Member[] }>(prefix + "/members");
  const links = useData<{
    shares: { id: string; role: string; created_at: string }[];
  }>(prefix + "/shares", undefined, owner);
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast("Link copied");
    } catch {
      setLink(value);
    }
  }
  function update(path: string, id: string, value?: string) {
    api(
      prefix + path + "/" + id,
      value ? { role: value } : undefined,
      value ? "PATCH" : "DELETE",
    )
      .then(() => {
        refresh(prefix + path);
        setLink("");
      })
      .catch(report);
  }
  return (
    <>
      <button
        className="outline wide"
        onClick={() => copy(location.origin + location.pathname)}
      >
        <Link2 />
        Copy link for existing members
      </button>
      {owner && (
        <>
          <h3>Invite by link</h3>
          <div className="row">
            <Roles value={role} change={setRole} />
            <button
              className="primary"
              onClick={() =>
                api<{ token: string }>(prefix + "/shares", { role })
                  .then((r) => {
                    const url = location.origin + "/join/" + r.token;
                    setLink(url);
                    copy(url);
                    refresh(prefix + "/shares");
                  })
                  .catch(report)
              }
            >
              Create and copy link
            </button>
          </div>
        </>
      )}
      {link && (
        <input
          aria-label="Share link"
          readOnly
          value={link}
          onFocus={(e) => e.target.select()}
        />
      )}
      {links.data?.shares.map((s) => (
        <div key={s.id} className="row sep">
          <small>
            {s.role} · {new Date(s.created_at).toLocaleString()}
          </small>
          <button
            className="danger push"
            onClick={() => update("/shares", s.id)}
          >
            Revoke
          </button>
        </div>
      ))}
      <h3>People with access</h3>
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
                change={(v) => update("/members", m.id, v)}
              />
              <button title="Remove" onClick={() => update("/members", m.id)}>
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
  result?: { summary?: string };
};
export function Facilitator({
  prefix,
  selected,
  doc,
  fit,
  comments,
}: Base & {
  selected: string[];
  doc: Y.Doc;
  fit: () => void;
  comments: () => void;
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
  const ops = useData<{
    operations: {
      operation_id: string;
      undone: boolean;
      kind?: string;
      created_at?: string;
    }[];
  }>(prefix + "/ai", 4000);
  const sticky = selected.filter(
    (s) =>
      doc.getMap<Y.Map<unknown>>("objects").get(s)?.get("type") === "sticky",
  );
  useEffect(() => {
    if (job && ["completed", "failed"].includes(job.status)) {
      finish(true);
      if (job.status === "completed") {
        refresh(prefix + "/ai");
        refresh(prefix + "/comments");
        setTimeout(fit, 350);
      }
    }
  }, [job?.status]);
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
      track(created.id);
      finish(false);
    } catch (e) {
      report(e);
    } finally {
      pending(false);
    }
  }
  const busy = sending || !!(id && !done && !error);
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
      <ErrorBox error={error || job?.error} />
      {job && (
        <div className="thread">
          <b>
            {job.kind} · {job.status}
          </b>
          <progress value={job.progress} max="100" />
          <p>{job.result?.summary}</p>
          {job.status === "completed" && (
            <button
              className="link"
              onClick={job.kind === "critique" ? comments : fit}
            >
              {job.kind === "critique" ? "View comments" : "Show on board"}
            </button>
          )}
        </div>
      )}
      {!!ops.data?.operations.length && <h3>Shared AI edits</h3>}
      {ops.data?.operations.map((o) => (
        <button
          className="outline wide"
          key={o.operation_id}
          disabled={o.undone}
          onClick={() =>
            api(prefix + "/ai/undo", { operation_id: o.operation_id })
              .then(() => {
                refresh(prefix + "/ai");
                toast("AI undo applied");
              })
              .catch(report)
          }
        >
          <Undo2 />
          {o.undone ? "Undone" : "Undo AI edit"} ·{" "}
          {o.kind ?? o.operation_id.slice(0, 6)}
          {o.created_at && (
            <small>{new Date(o.created_at).toLocaleTimeString()}</small>
          )}
        </button>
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
