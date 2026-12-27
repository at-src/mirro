import { useEffect, useRef, useState } from "react";
import {
  Bell,
  ChevronRight,
  Clock3,
  Ellipsis,
  LayoutGrid,
  LogOut,
  Menu,
  Pencil,
  Plus,
  Search,
  Trash2,
  Users,
  X,
} from "lucide-react";
import {
  api,
  Avatar,
  ErrorBox,
  Logo,
  logout,
  Modal,
  refresh,
  report,
  Roles,
  useData,
  type Board,
  type Member,
  type Role,
  type User,
} from "./core";

export function Inbox() {
  const [show, set] = useState(false);
  const { data, error } = useData<{
    notifications: {
      id: string;
      board_id: string;
      object_id: string;
      kind: string;
      text: string;
      name: string;
      read: boolean;
    }[];
  }>("/notifications", 5000);
  return (
    <>
      <button
        title="Notifications"
        aria-label="Notifications"
        className="bell"
        onClick={() => set(true)}
      >
        <Bell />
        {data?.notifications.some((n) => !n.read) && <i />}
      </button>
      {show && (
        <Modal title="Notifications" close={() => set(false)}>
          <ErrorBox error={error} />
          {!data?.notifications.length && <p>No notifications yet.</p>}
          {data?.notifications.map((n) => (
            <button
              key={n.id}
              className="inboxItem"
              onClick={async () => {
                await api("/notifications/" + n.id + "/read", {}).catch(report);
                const target =
                  "/board/" + n.board_id + "?thread=" + n.object_id;
                if (location.pathname + location.search === target)
                  location.reload();
                else location.assign(target);
              }}
            >
              <b>
                {n.read ? "" : "● "}
                {n.name} {n.kind === "mention" ? "mentioned you" : "replied"}
              </b>
              {n.text}
            </button>
          ))}
        </Modal>
      )}
    </>
  );
}
function Members({ id }: { id: string }) {
  const [role, setRole] = useState("editor");
  const path = "/workspaces/" + id + "/members";
  const { data, error } = useData<{ members: Member[] }>(path);
  return (
    <>
      <p>
        Invite an existing Mirro user by email. Their role applies to boards in
        this workspace.
      </p>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          api(path, { email: new FormData(form).get("email"), role })
            .then(() => {
              refresh(path);
              form.reset();
            })
            .catch(report);
        }}
      >
        <input type="email" placeholder="name@team.com" name="email" required />
        <Roles value={role} change={setRole} />
        <button className="primary">Add</button>
      </form>
      <ErrorBox error={error} />
      {data?.members.map((m) => (
        <div className="row sep" key={m.id}>
          <Avatar name={m.name} />
          {m.name}
          <small className="push">{m.role}</small>
          {m.role !== "owner" && (
            <button
              aria-label="Remove member"
              onClick={() =>
                api(path + "/" + m.id, undefined, "DELETE")
                  .then(() => refresh(path))
                  .catch(report)
              }
            >
              <Trash2 />
            </button>
          )}
        </div>
      ))}
    </>
  );
}
export function Mini({ kind }: { kind: string }) {
  return (
    <div aria-hidden="true" className={"mini " + kind}>
      {kind === "blank" ? (
        <Plus />
      ) : (
        Array.from({ length: kind === "journey" ? 5 : 3 }, (_, i) => (
          <span key={i}>
            <i />
            <i />
            <i />
          </span>
        ))
      )}
    </div>
  );
}
type Workspace = { id: string; name: string; owner_id: string; role: Role };

function WorkspaceActions({
  space,
  open,
}: {
  space: Workspace;
  open: (action: "rename" | "delete") => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const id = "actions-" + space.id;
  function choose(action: "rename" | "delete") {
    menu.current?.hidePopover();
    open(action);
  }
  return (
    <>
      <button
        aria-label={"Workspace options for " + space.name}
        popoverTarget={id}
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const popup = menu.current!;
          popup.style.left = Math.max(8, rect.right - 215) + "px";
          popup.style.top =
            Math.min(rect.bottom, window.innerHeight - 120) + "px";
        }}
      >
        <Ellipsis />
      </button>
      <div id={id} ref={menu} className="drop workspaceMenu" popover="auto">
        <button onClick={() => choose("rename")}>
          <Pencil /> Rename workspace
        </button>
        <button className="danger" onClick={() => choose("delete")}>
          <Trash2 /> Delete workspace
        </button>
      </div>
    </>
  );
}

const phone = window.matchMedia("(max-width: 680px)");

export default function Dashboard({
  user,
  openBlank,
}: {
  user: User;
  openBlank: (board: Board) => void;
}) {
  const drawer = useRef<HTMLDialogElement>(null);
  const [mobile, setMobile] = useState(phone.matches);
  useEffect(() => {
    function resize() {
      drawer.current?.close();
      setMobile(phone.matches);
    }
    phone.addEventListener("change", resize);
    return () => phone.removeEventListener("change", resize);
  }, []);
  const [filter, setFilter] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [dialog, set] = useState("");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const { data: spaces, error } = useData<{ workspaces: Workspace[] }>(
    "/workspaces",
  );
  const boards = useData<{ boards: Board[] }>("/boards", 12000);
  const current = spaces?.workspaces.find((w) => w.id === filter);
  const target = spaces?.workspaces.find((w) => w.id === workspace);
  const writable = spaces?.workspaces.filter(
    (w) => w.role === "owner" || w.role === "editor",
  );
  const list = (boards.data?.boards || [])
    .filter(
      (b) =>
        (!current || b.workspace_id === current.id) &&
        b.name.toLowerCase().includes(search.toLowerCase()),
    )
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  function create(type: string) {
    if (type !== "space" && writable?.length === 0) {
      set("space");
      return;
    }
    // Fetch the editor while the user names the board. Opening it retries
    // the import and handles any error if the chunk is still unavailable.
    if (type === "blank") void import("./Editor").catch(() => {});
    setWorkspace(
      writable?.find((w) => w.id === filter)?.id ||
        writable?.find((w) => w.owner_id === user.id)?.id ||
        writable?.[0]?.id ||
        "",
    );
    set(type);
  }
  async function deleteWorkspace() {
    if (busy || !target) return;
    setBusy(true);
    try {
      await api("/workspaces/" + target.id, undefined, "DELETE");
      if (filter === target.id) setFilter("");
      await Promise.all([
        refresh("/workspaces"),
        refresh("/boards"),
        refresh("/notifications"),
      ]);
      set("");
    } catch (e) {
      report(e);
    } finally {
      setBusy(false);
    }
  }
  const namingSpace = dialog === "space" || dialog === "rename";
  const title = (
    {
      space: "New workspace",
      rename: "Rename workspace",
      delete: "Delete workspace",
      members: "Workspace members",
      retro: "Retrospective",
      journey: "User journey",
      blank: "New board",
    } as Record<string, string>
  )[dialog];
  function selectWorkspace(id: string) {
    setFilter(id);
    drawer.current?.close();
  }
  const sidebar = (
    <aside className="sidebar">
      {mobile && (
        <button
          className="closeDrawer"
          aria-label="Close workspaces"
          onClick={() => drawer.current?.close()}
        >
          <X />
        </button>
      )}
      <Logo />
      <button
        className={!current ? "active" : ""}
        onClick={() => selectWorkspace("")}
      >
        <LayoutGrid />
        All boards
      </button>
      <div className="row">
        <small>WORKSPACES</small>
        <button
          className="push"
          title="New workspace"
          onClick={() => {
            drawer.current?.close();
            create("space");
          }}
        >
          <Plus />
        </button>
      </div>
      <div className="workspaceList">
        {spaces?.workspaces.map((w) => (
          <div
            key={w.id}
            className={"workspaceRow" + (filter === w.id ? " active" : "")}
          >
            <button
              aria-label={w.name}
              aria-pressed={filter === w.id}
              title={w.name}
              onClick={() => selectWorkspace(w.id)}
            >
              <span className="tile">{w.name[0]}</span>
              <span>{w.name}</span>
            </button>
            {w.owner_id === user.id && (
              <WorkspaceActions
                space={w}
                open={(action) => {
                  drawer.current?.close();
                  setWorkspace(w.id);
                  set(action);
                }}
              />
            )}
          </div>
        ))}
      </div>
      <div className="user row">
        <Avatar name={user.name} />
        <b>{user.name}</b>
        <button className="push logout" aria-label="Log out" onClick={logout}>
          <LogOut />
          <span aria-hidden="true">Log out</span>
        </button>
      </div>
    </aside>
  );
  return (
    <main className="dash">
      {mobile ? (
        <dialog
          ref={drawer}
          className="workspaceDrawer"
          aria-label="Workspaces"
          onClick={(e) => {
            if (e.target === e.currentTarget) e.currentTarget.close();
          }}
        >
          {sidebar}
        </dialog>
      ) : (
        sidebar
      )}
      <section className="dashbody">
        <header>
          {mobile && (
            <button
              aria-label="Open workspaces"
              aria-haspopup="dialog"
              onClick={() => drawer.current?.showModal()}
            >
              <Menu />
            </button>
          )}
          <div className="row">
            <Logo />
            <Search />
            <input
              type="search"
              placeholder="Search boards"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <Inbox />
        </header>
        <article>
          <div className="row boardHeading">
            <h1>{current?.name || "All boards"}</h1>
            {current?.owner_id === user.id && (
              <button onClick={() => set("members")}>
                <Users />
                Members
              </button>
            )}
            <button className="primary push" onClick={() => create("blank")}>
              <Plus />
              New board
            </button>
          </div>
          <ErrorBox error={error || boards.error} />
          <h3>Start with a template</h3>
          <div className="templates">
            {["blank", "retro", "journey"].map((t, i) => (
              <button key={t} onClick={() => create(t)}>
                <Mini kind={t} />
                {["Blank board", "Retrospective", "User journey"][i]}
                <ChevronRight className="push" />
              </button>
            ))}
          </div>
          <h3>
            <Clock3 />
            Recently updated
          </h3>
          {list.length === 0 && boards.data && (
            <div className="empty">
              {search
                ? "No matching boards"
                : "Your boards will appear here. Create a board to get started."}
            </div>
          )}
          {list.map((b) => (
            <a className="boardlink row" key={b.id} href={"/board/" + b.id}>
              <span className="tile">
                <LayoutGrid />
              </span>
              <b>{b.name}</b>
              <small>{b.role}</small>
              <small className="push">
                {new Date(b.updated_at).toLocaleDateString()}
              </small>
              <ChevronRight />
            </a>
          ))}
        </article>
      </section>
      {dialog && (
        <Modal title={title} close={() => !busy && set("")}>
          {dialog === "members" ? (
            <Members id={filter} />
          ) : dialog === "delete" ? (
            <>
              <p>
                Permanently delete <b>{target?.name}</b> and all its boards,
                comments, and version history for everyone? Shared links will
                stop working. This cannot be undone.
              </p>
              <div className="row">
                <button
                  autoFocus
                  className="push"
                  disabled={busy}
                  onClick={() => set("")}
                >
                  Cancel
                </button>
                <button
                  className="danger outline"
                  disabled={busy || !target}
                  onClick={deleteWorkspace}
                >
                  <Trash2 /> Delete workspace
                </button>
              </div>
            </>
          ) : (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const name = String(
                  new FormData(e.currentTarget).get("name") ?? "",
                ).trim();
                if (busy || !name) return;
                setBusy(true);
                try {
                  if (dialog === "rename") {
                    await api("/workspaces/" + workspace, { name }, "PATCH");
                    await refresh("/workspaces");
                    set("");
                  } else if (dialog === "space") {
                    const w = await api<{ id: string }>("/workspaces", {
                      name,
                    });
                    await refresh("/workspaces");
                    setFilter(w.id);
                    set("");
                  } else {
                    const b = await api<Board>("/boards", {
                      name,
                      workspace_id: workspace || undefined,
                    });
                    if (dialog === "blank") {
                      openBlank(b);
                    } else {
                      sessionStorage.setItem("template:" + b.id, dialog);
                      location.href = "/board/" + b.id;
                    }
                  }
                } catch (e) {
                  report(e);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label>
                Name
                <input
                  name="name"
                  autoFocus
                  required
                  maxLength={120}
                  pattern=".*\S.*"
                  title="Enter a name containing at least one non-space character"
                  defaultValue={
                    dialog === "rename"
                      ? target?.name
                      : dialog === "space"
                        ? ""
                        : dialog === "blank"
                          ? "Untitled board"
                          : title
                  }
                  onFocus={(e) => e.target.select()}
                />
              </label>
              {!namingSpace && (
                <label>
                  Workspace
                  <select
                    value={workspace}
                    onChange={(e) => setWorkspace(e.target.value)}
                  >
                    {writable?.map((w) => (
                      <option value={w.id} key={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <button
                className="primary wide"
                disabled={busy || (dialog === "rename" && !target)}
              >
                {dialog === "rename"
                  ? "Save changes"
                  : dialog === "space"
                    ? "Create workspace"
                    : busy ? "Creating board…" : "Create board"}
              </button>
            </form>
          )}
        </Modal>
      )}
    </main>
  );
}
