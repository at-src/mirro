import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { ArrowRight, MousePointer2, Star } from "lucide-react";
import "@fontsource-variable/inter";
import "./style.css";
import {
  api,
  ApiError,
  dashboardPaths,
  ErrorBox,
  Logo,
  logout,
  Notices,
  query,
  rememberBoard,
  token,
  useData,
  type Board,
  type User,
} from "./core";
import Dashboard from "./Dashboard";
const path = location.pathname;
const boardId = path.match(/^\/boards?\/([^/]+)/)?.[1];
const share = path.match(/^\/join\/([^/]+)/)?.[1];
const fragment = new URLSearchParams(location.hash.slice(1));
if (fragment.get("token")) {
  sessionStorage.setItem("token", fragment.get("token")!);
  history.replaceState({}, "", path + location.search);
}

// Start the bundle and both membership-checked requests alongside /me. Only
// mount the room after Account has supplied a user (including offline recovery).
const loadEditor = () => import("./Editor");
function openBoard(id: string, created?: Board) {
  const prefix = "/boards/" + id;
  // A new browser can fetch the durable Yjs snapshot while the editor loads.
  // Returning browsers already have IndexedDB and only need the generation.
  const account = localStorage.getItem("mirro:account:" + token().slice(-24));
  const state = account && localStorage.getItem("mirro:board:" + JSON.parse(account).id + ":" + id)
    ? "/state" : "/state?bootstrap=true";
  return {
    id,
    freshBlank: !!created && !sessionStorage.getItem("template:" + id),
    editor: loadEditor().catch(() => null),
    metadata: Promise.all([
      // POST /boards already returned the authorized board. Still fetch the
      // current generation before opening local storage or editing.
      created ?? api<Board>(prefix),
      api<{ generation: number; updates?: string[] }>(prefix + state),
    ]).then(
      ([board, { generation, updates }]) => ({ board, generation, updates }),
      (error: unknown) => ({ error }),
    ),
  };
}
function startSession() {
  return { opening: boardId ? openBoard(boardId) : null };
}
const initialSession = token() ? startSession() : null;

function Auth({ onSuccess }: { onSuccess: (user: User) => void }) {
  const [register, setRegister] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <main className="auth">
      <section>
        <Logo />
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError("");
            try {
              const fields = Object.fromEntries(new FormData(e.currentTarget));
              const result = await api<{ token: string; user: User }>(
                "/auth/" + (register ? "register" : "login"),
                fields,
              );
              localStorage.setItem("token", result.token);
              onSuccess(result.user);
            } catch (e) {
              setError((e as Error).message);
              setBusy(false);
            }
          }}
        >
          <h1>{register ? "Create your account" : "Welcome back"}</h1>
          <p>
            {share
              ? "Sign in or create an account to join this board."
              : register
                ? "Start your first shared whiteboard."
                : "Sign in to your Mirro workspace."}
          </p>
          {register && (
            <label>
              Full name
              <input
                required
                name="name"
                placeholder="Alex Morgan"
                autoComplete="name"
              />
            </label>
          )}
          <label>
            Email
            <input
              name="email"
              type="email"
              autoComplete="email"
              placeholder="you@company.com"
              required
            />
          </label>
          <label>
            Password
            <input
              name="password"
              type="password"
              autoComplete={register ? "new-password" : "current-password"}
              minLength={8}
              placeholder={
                register ? "At least 8 characters" : "Enter your password"
              }
              required
            />
          </label>
          <ErrorBox error={error} />
          <button className="primary wide" disabled={busy}>
            {busy ? "Please wait…" : register ? "Create account" : "Sign in"}{" "}
            <ArrowRight />
          </button>
          <div className="switch">
            {register ? "Have an account?" : "New to Mirro?"}{" "}
            <button
              type="button"
              className="link"
              onClick={() => {
                setRegister(!register);
                setError("");
              }}
            >
              {register ? "Sign in" : "Create account"}
            </button>
          </div>
        </form>
        <small>Mirro · Collaborative whiteboards</small>
      </section>
      <aside className="art" aria-hidden="true">
        <div className="scene">
          <div className="art-note yellow">
            What if we made it simpler?<span>✳</span>
          </div>
          <svg className="swoop" viewBox="0 0 270 140">
            <path
              d="M9 14 C 15 147 144 128 143 65 C139 2 52 105 246 105 M220 85 L250 105 223 124"
              fill="none"
              stroke="#28233d"
              strokeWidth="5"
              strokeLinecap="round"
            />
          </svg>
          <div className="art-note mint">
            <Star size={70} fill="#fefafb" strokeWidth={1.5} />
            Try it out
          </div>
          <div className="art-note pink">Ship it!</div>
          <div className="pointer violet">
            <MousePointer2 />
            Maya
          </div>
          <div className="pointer coral">
            <MousePointer2 />
            Kai
          </div>
        </div>
      </aside>
    </main>
  );
}
function Account({ opening: initialOpening }: ReturnType<typeof startSession>) {
  const [opening, setOpening] = useState(initialOpening);
  useEffect(() => {
    if (share) return;
    const accountToken = token();
    function accountChanged() {
      if (token() !== accountToken) location.reload();
    }
    function navigate() {
      // History navigation and direct board links re-check access and generation.
      const id = location.pathname.match(/^\/boards?\/([^/]+)/)?.[1];
      if (!id) {
        for (const path of dashboardPaths) void query.invalidateQueries({queryKey: [path]});
      }
      setBundleError(undefined);
      setOpening(id ? openBoard(id) : null);
    }
    function follow(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
          event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
      const link = event.target.closest<HTMLAnchorElement>("a[data-route]");
      if (!link || link.origin !== location.origin || link.target || link.hasAttribute("download")) return;
      event.preventDefault();
      if (location.href !== link.href) history.pushState(null, "", link.href);
      navigate();
    }
    document.addEventListener("click", follow);
    window.addEventListener("storage", accountChanged);
    window.addEventListener("popstate", navigate);
    return () => {
      document.removeEventListener("click", follow);
      window.removeEventListener("storage", accountChanged);
      window.removeEventListener("popstate", navigate);
    };
  }, []);
  const { data, error } = useData<User>("/me");
  const [bundle, setBundle] = useState<Awaited<ReturnType<typeof loadEditor>>>();
  const [bundleError, setBundleError] = useState<unknown>();
  useEffect(() => {
    // Subscribe while /me is pending. A lazy boundary mounted after /me
    // otherwise delays displaying even an already-downloaded editor.
    let closed = false;
    if (opening) void opening.editor.then(module => module ?? loadEditor())
      .then(module => { if (!closed) setBundle(module); }, error => { if (!closed) setBundleError(error); });
    // On a returning visit the dashboard requests can overlap /me. Each
    // endpoint checks membership, and rendering still waits for identity.
    if (!opening && !share && !data) {
      for (const path of dashboardPaths) {
        void query.prefetchQuery({queryKey:[path], queryFn: () => api(path)});
      }
    }
    return () => { closed = true; };
  }, [opening]);
  const [joinError, setError] = useState("");
  const cache = "mirro:account:" + token().slice(-24);
  useEffect(() => {
    if (data) localStorage.setItem(cache, JSON.stringify(data));
  }, [data]);
  useEffect(() => {
    if (share && data)
      api<Board>("/join", { token: share })
        .then((b) => location.replace("/board/" + b.id))
        .catch((e) => setError(e.message));
  }, [!!data]);
  const user =
    data ||
    (!navigator.onLine || (error && !(error instanceof ApiError))
      ? JSON.parse(localStorage.getItem(cache) || "null")
      : null);
  if (joinError || (!user && error))
    return (
      <div className="center">
        <ErrorBox error={joinError || error} />
        <a href="/">Home</a>
        <button onClick={logout}>Sign out</button>
      </div>
    );
  if (!user || share) return <div className="center">Opening Mirro…</div>;
  if (!opening) return (
    <Dashboard user={user} openCreated={(board) => {
      rememberBoard(board);
      history.pushState(null, "", "/board/" + board.id);
      setBundleError(undefined);
      setOpening(openBoard(board.id, board));
    }} />
  );
  if (bundleError) return <ErrorBox error={bundleError} />;
  if (!bundle) return <div className="center">Opening canvas…</div>;
  const Editor = bundle.default;
  return <Editor key={opening.id} id={opening.id} metadata={opening.metadata}
    freshBlank={opening.freshBlank} user={user} />;
}
function App() {
  const [session, setSession] = useState(initialSession);
  useEffect(() => {
    if (session && import.meta.env.PROD && "serviceWorker" in navigator) {
      void installOfflineShell(!!session.opening).catch((error) =>
        console.warn("Unable to install offline support", error),
      );
    }
  }, [session]);
  if (session) return <Account opening={session.opening} />;
  return (
    <Auth onSuccess={(user) => {
      // The login and registration responses include the authenticated profile.
      query.setQueryData(["/me"], user);
      setSession(startSession());
    }} />
  );
}
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={query}>
    <App />
    <Notices />
  </QueryClientProvider>,
);
async function installOfflineShell(opening: boolean) {
  // Don't compete with the first navigation for bandwidth while precaching
  // optional export and font assets. Failure must not prevent online editing.
  if (opening) {
    await new Promise<void>((resolve) => {
      // Still install the shell if the initial board is no longer accessible.
      const timer = window.setTimeout(done, 5000);
      function done() {
        window.clearTimeout(timer);
        window.removeEventListener("mirro:canvas-ready", done);
        resolve();
      }
      window.addEventListener("mirro:canvas-ready", done);
    });
    await new Promise<void>((done) =>
      requestAnimationFrame(() => requestAnimationFrame(() => done())),
    );
  }
  if (document.readyState !== "complete") {
    await new Promise<void>((done) =>
      window.addEventListener("load", () => done(), { once: true }),
    );
  }
  await navigator.serviceWorker.register("/sw.js");
}
