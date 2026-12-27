import { useEffect, useRef, useState } from "react";
import {
  Bell,
  ChevronRight,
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
  query,
  refresh,
  rememberBoard,
  report,
  Roles,
  useData,
  type Board,
  type Member,
  type Role,
  type User,
} from "./core";

export function Inbox({boardId, focus}:{
  boardId?:string;
  focus?:(objectId:string, commentId:string)=>void;
}) {
  const [show, set] = useState(false);
  const [busy, setBusy] = useState(false);
  const { data, error } = useData<{
    unread_count: number;
    notifications: {
      id: string;
      board_id: string;
      board_name: string;
      comment_id: string;
      created_at: string;
      object_id: string;
      kind: string;
      text: string;
      name: string;
      read: boolean;
    }[];
  }>("/notifications", 5000);
  const unread = data?.unread_count ?? 0;
  return (
    <>
      <button
        title="Notifications"
        aria-label="Notifications"
        className="bell"
        aria-description={unread + " unread"}
        onClick={() => { set(true); void refresh("/notifications"); }}
      >
        <Bell />
        {unread > 0 && <i aria-hidden="true">{unread > 99 ? "99+" : unread}</i>}
      </button>
      {show && (
        <Modal title="Notifications" close={() => set(false)}>
          <ErrorBox error={error} />
          {unread > 0 && (
            <button
              className="link push"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await api("/notifications/read-all", {});
                  await refresh("/notifications");
                } catch (e) {
                  report(e);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Mark all as read
            </button>
          )}
          {!data && !error && <p>Loading notifications…</p>}
          {data && !data.notifications.length && <p>No notifications yet.</p>}
          {data?.notifications.map((n) => (
            <button
              key={n.id}
              className="inboxItem"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await api("/notifications/" + n.id + "/read", {});
                  set(false);
                  if (focus && boardId===n.board_id) {
                    const url=new URL(location.href);
                    url.searchParams.set("thread",n.object_id);
                    url.searchParams.set("comment",n.comment_id);
                    history.replaceState(null,"",url);
                    focus(n.object_id,n.comment_id);
                  } else {
                    const params=new URLSearchParams({thread:n.object_id,comment:n.comment_id});
                    location.assign("/board/"+n.board_id+"?"+params);
                  }
                } catch (e) {
                  report(e);
                } finally {
                  setBusy(false);
                  void refresh("/notifications");
                }
              }}
            >
              <b>
                {n.read ? "" : "● "}
                {n.name} {n.kind === "mention" ? "mentioned you" : "replied"}
              </b>
              <div className="inboxPreview">{n.text}</div>
              <small>{n.board_name} · <time dateTime={n.created_at}>
                {new Date(n.created_at).toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"})}
              </time></small>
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

function ItemActions({
  item,
  kind,
  open,
}: {
  item: Workspace | Board;
  kind: "workspace" | "board";
  open: (action: "rename" | "delete") => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const id = kind + "-actions-" + item.id;
  function choose(action: "rename" | "delete") {
    menu.current?.hidePopover();
    open(action);
  }
  return (
    <>
      <button
        aria-label={(kind === "board" ? "Board" : "Workspace") + " options for " + item.name}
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
          <Pencil /> Rename {kind}
        </button>
        {item.role === "owner" && (
          <button className="danger" onClick={() => choose("delete")}>
            <Trash2 /> Delete {kind}
          </button>
        )}
      </div>
    </>
  );
}

const phone = window.matchMedia("(max-width: 680px)");

export default function Dashboard({
  user,
  openCreated,
}: {
  user: User;
  openCreated: (board: Board) => void;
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
  const [sort, setSort] = useState("updated");
  const [boardId, setBoardId] = useState("");
  const [busy, setBusy] = useState(false);
  const { data: spaces, error } = useData<{ workspaces: Workspace[] }>(
    "/workspaces",
  );
  const boards = useData<{ boards: Board[] }>("/boards", 12000);
  const board = boards.data?.boards.find(b => b.id === boardId);
  const spaceNames = new Map(spaces?.workspaces.map(w => [w.id, w.name]));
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
    .sort((a, b) => {
      if (sort === "name") return a.name.localeCompare(b.name, undefined, {sensitivity:"base", numeric:true});
      const key = sort === "created" ? "created_at" : "updated_at";
      return b[key].localeCompare(a[key]);
    });
  function create(type: string) {
    if (type !== "space" && writable?.length === 0) {
      set("space");
      return;
    }
    // Fetch the editor while the user names the board. Opening it retries
    // the import and handles any error if the chunk is still unavailable.
    if (type !== "space") void import("./Editor").catch(() => {});
    setWorkspace(
      writable?.find((w) => w.id === filter)?.id ||
        writable?.find((w) => w.owner_id === user.id)?.id ||
        writable?.[0]?.id ||
        "",
    );
    set(type);
  }
  const deletingBoard = dialog === "deleteBoard";
  const deletion = deletingBoard ? board : target;
  async function confirmDeletion() {
    if (busy || !deletion || deletion.role !== "owner") return;
    setBusy(true);
    try {
      await api((deletingBoard ? "/boards/" : "/workspaces/") + deletion.id, undefined, "DELETE");
      if (deletingBoard) {
        void query.cancelQueries({queryKey:["/boards"]});
        query.setQueryData<{boards:Board[]}>(["/boards"], old => old && ({
          boards: old.boards.filter(b => b.id !== deletion.id),
        }));
        void refresh("/boards");
        void refresh("/notifications");
      } else {
        if (filter === deletion.id) setFilter("");
        await Promise.all([refresh("/workspaces"), refresh("/boards"), refresh("/notifications")]);
      }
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
      renameBoard: "Rename board",
      deleteBoard: "Delete board",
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
              <ItemActions
                kind="workspace"
                item={w}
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
          <div className="row boardListHeading">
            <h3>Boards{boards.data && " (" + list.length + ")"}</h3>
            <select className="push" aria-label="Sort boards" value={sort} onChange={e=>setSort(e.target.value)}>
              <option value="updated">Recently updated</option>
              <option value="created">Recently created</option>
              <option value="name">Alphabetical</option>
            </select>
          </div>
          {boards.isLoading && <div className="empty" role="status">Loading boards…</div>}
          {list.length === 0 && boards.data && (
            <div className="empty">
              {search
                ? "No matching boards"
                : "Your boards will appear here. Create a board to get started."}
            </div>
          )}
          {list.map((b) => (
            <div className="boardRow" key={b.id}>
              <a className="boardlink row" href={"/board/" + b.id} data-route>
                <span className="tile"><LayoutGrid /></span>
                <span className="boardName">
                  <b title={b.name}>{b.name}</b>
                  {!current && spaces && <small>{spaceNames.get(b.workspace_id) ?? "Shared with you"}</small>}
                </span>
                <small className="boardRole">{b.role}</small>
                <small className="push boardDate" title={sort === "created" ? "Created" : "Updated"}>
                  {new Date(sort === "created" ? b.created_at : b.updated_at).toLocaleDateString()}
                </small>
                <ChevronRight />
              </a>
              {(b.role === "owner" || b.role === "editor") && (
                <ItemActions kind="board" item={b} open={action=>{
                  setBoardId(b.id);
                  set(action === "rename" ? "renameBoard" : "deleteBoard");
                }} />
              )}
            </div>
          ))}
        </article>
      </section>
      {dialog && (
        <Modal title={title} close={() => !busy && set("")}>
          {dialog === "members" ? (
            <Members id={filter} />
          ) : dialog === "delete" || deletingBoard ? (
            <>
              <p>
                Permanently delete <b>{deletion?.name}</b> and {deletingBoard ? "its contents" : "all its boards"},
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
                  disabled={busy || deletion?.role !== "owner"}
                  onClick={confirmDeletion}
                >
                  <Trash2 /> {title}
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
                  if (dialog === "renameBoard") {
                    if (!board || !["editor","owner"].includes(board.role)) return;
                    const renamed = await api<Board>("/boards/" + board.id, {name}, "PATCH");
                    rememberBoard(renamed);
                    set("");
                  } else if (dialog === "rename") {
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
                    if (dialog !== "blank") sessionStorage.setItem("template:" + b.id, dialog);
                    openCreated(b);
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
                    dialog === "renameBoard" ? board?.name : dialog === "rename"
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
              {!namingSpace && dialog !== "renameBoard" && (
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
                disabled={busy || (dialog === "rename" && !target) ||
                  (dialog === "renameBoard" && (!board || !["owner","editor"].includes(board.role)))}
              >
                {dialog === "rename" || dialog === "renameBoard"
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
