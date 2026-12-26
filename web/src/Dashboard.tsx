import { useState } from "react";
import {
  Bell,
  ChevronRight,
  Clock3,
  LayoutGrid,
  LogOut,
  Plus,
  Search,
  Trash2,
  Users,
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
function LogoutButton({ mobile = false }: { mobile?: boolean }) {
  return (
    <button
      className={mobile ? "mobile logout" : "push logout"}
      aria-label="Log out"
      onClick={logout}
    >
      {mobile ? (
        "Log out"
      ) : (
        <>
          <LogOut />
          <span aria-hidden="true">Log out</span>
        </>
      )}
    </button>
  );
}
export default function Dashboard({ user }: { user: User }) {
  const [filter, setFilter] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [dialog, set] = useState("");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const { data: spaces, error } = useData<{
    workspaces: { id: string; name: string; owner_id: string }[];
  }>("/workspaces");
  const boards = useData<{ boards: Board[] }>("/boards", 12000);
  const current = spaces?.workspaces.find((w) => w.id === filter);
  const list = (boards.data?.boards || [])
    .filter(
      (b) =>
        (!filter || b.workspace_id === filter) &&
        b.name.toLowerCase().includes(search.toLowerCase()),
    )
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  function create(type: string) {
    setWorkspace(
      filter ||
        spaces?.workspaces.find((w) => w.owner_id === user.id)?.id ||
        "",
    );
    set(type);
  }
  const title = (
    {
      space: "New workspace",
      members: "Workspace members",
      retro: "Retrospective",
      journey: "User journey",
      blank: "New board",
    } as Record<string, string>
  )[dialog];
  return (
    <main className="dash">
      <aside className="sidebar">
        <Logo />
        <button
          className={!filter ? "active" : ""}
          onClick={() => setFilter("")}
        >
          <LayoutGrid />
          All boards
        </button>
        <div className="row">
          <small>WORKSPACES</small>
          <button
            className="push"
            title="New workspace"
            onClick={() => create("space")}
          >
            <Plus />
          </button>
        </div>
        {spaces?.workspaces.map((w) => (
          <button
            key={w.id}
            onClick={() => setFilter(w.id)}
            className={filter === w.id ? "active" : ""}
          >
            <span className="tile">{w.name[0]}</span>
            {w.name}
          </button>
        ))}
        <div className="user row">
          <Avatar name={user.name} />
          <b>{user.name}</b>
          <LogoutButton />
        </div>
      </aside>
      <section className="dashbody">
        <header>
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
          <LogoutButton mobile />
        </header>
        <article>
          <div className="row">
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
        <Modal title={title} close={() => set("")}>
          {dialog === "members" ? (
            <Members id={filter} />
          ) : (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const name = new FormData(e.currentTarget).get("name");
                setBusy(true);
                try {
                  if (dialog === "space") {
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
                    if (dialog !== "blank")
                      sessionStorage.setItem("template:" + b.id, dialog);
                    location.href = "/board/" + b.id;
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
                  defaultValue={
                    dialog === "space"
                      ? ""
                      : dialog === "blank"
                        ? "Untitled board"
                        : title
                  }
                  onFocus={(e) => e.target.select()}
                />
              </label>
              {dialog !== "space" && (
                <label>
                  Workspace
                  <select
                    value={workspace}
                    onChange={(e) => setWorkspace(e.target.value)}
                  >
                    {spaces?.workspaces.map((w) => (
                      <option value={w.id} key={w.id}>
                        {w.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <button className="primary wide" disabled={busy}>
                Create {dialog === "space" ? "workspace" : "board"}
              </button>
            </form>
          )}
        </Modal>
      )}
    </main>
  );
}
