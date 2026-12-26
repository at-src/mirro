import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { ArrowRight, MousePointer2, Star } from "lucide-react";
import "@fontsource-variable/inter";
import "./style.css";
import {
  api,
  ApiError,
  ErrorBox,
  Logo,
  logout,
  Notices,
  query,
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
function openBoard(id: string) {
  const prefix = "/boards/" + id;
  // A new browser can fetch the durable Yjs snapshot while the editor loads.
  // Returning browsers already have IndexedDB and only need the generation.
  const account = localStorage.getItem("mirro:account:" + token().slice(-24));
  const state = account && localStorage.getItem("mirro:board:" + JSON.parse(account).id + ":" + id)
    ? "/state" : "/state?bootstrap=true";
  return {
    id,
    editor: loadEditor().catch(() => null),
    metadata: Promise.all([
      api<Board>(prefix),
      api<{ generation: number; updates?: string[] }>(prefix + state),
    ]).then(
      ([board, { generation, updates }]) => ({ board, generation, updates }),
      (error: unknown) => ({ error }),
    ),
  };
}
const opening = boardId && token() ? openBoard(boardId) : null;

function Auth() {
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
              const result = await api<{ token: string }>(
                "/auth/" + (register ? "register" : "login"),
                fields,
              );
              localStorage.setItem("token", result.token);
              location.reload();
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
function Account() {
  const { data, error } = useData<User>("/me");
  const [bundle, setBundle] = useState<Awaited<ReturnType<typeof loadEditor>>>();
  const [bundleError, setBundleError] = useState<unknown>();
  useEffect(() => {
    // Subscribe while /me is pending. A lazy boundary mounted after /me
    // otherwise delays displaying even an already-downloaded editor.
    if (opening) void opening.editor.then(module => module ?? loadEditor())
      .then(setBundle, setBundleError);
  }, []);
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
  if (!opening) return <Dashboard user={user} />;
  if (bundleError) return <ErrorBox error={bundleError} />;
  if (!bundle) return <div className="center">Opening canvas…</div>;
  const Editor = bundle.default;
  return <Editor id={opening.id} metadata={opening.metadata} user={user} />;
}
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={query}>
    {token() ? <Account /> : <Auth />}
    <Notices />
  </QueryClientProvider>,
);
async function installOfflineShell() {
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
if (import.meta.env.PROD && "serviceWorker" in navigator)
  void installOfflineShell().catch((error) =>
    console.warn("Unable to install offline support", error),
  );
