import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import "@fontsource-variable/inter";
import "./style.css";
import {
  api,
  ApiError,
  dashboardPaths,
  ErrorBox,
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
function mount() {
  const session = startSession();
  createRoot(document.getElementById("root")!).render(
    <QueryClientProvider client={query}>
      <Account opening={session.opening} />
      <Notices />
    </QueryClientProvider>,
  );
  if (import.meta.env.PROD && "serviceWorker" in navigator) {
    void installOfflineShell(!!session.opening).catch((error) =>
      console.warn("Unable to install offline support", error),
    );
  }
}

// Bind the real API to the already interactive form without replacing
// the inputs, losing focus or dropping password-manager autofill.
function bindLogin(form: HTMLFormElement) {
  const submit = form.querySelector<HTMLButtonElement>("button[type=submit]")!;
  const toggle = form.querySelector<HTMLButtonElement>(".switch button")!;
  const label = submit.querySelector("span")!;
  const error = form.querySelector<HTMLElement>(".error")!;
  let busy = false;
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    error.hidden = true;
    const fields = Object.fromEntries(new FormData(form));
    const register = "name" in fields;
    submit.disabled = toggle.disabled = true;
    label.textContent = "Please wait…";
    try {
      const result = await api<{ token: string; user: User }>(
        register ? "/auth/register" : "/auth/login", fields,
      );
      localStorage.setItem("token", result.token);
      query.setQueryData(["/me"], result.user);
      mount();
    } catch (e) {
      error.textContent = (e as Error).message;
      error.hidden = false;
      label.textContent = register ? "Create account" : "Sign in";
      submit.disabled = toggle.disabled = busy = false;
    }
  };
  if (form.dataset.pending) {
    submit.disabled = toggle.disabled = false;
    label.textContent = form.querySelector("#full-name")!.hasAttribute("hidden")
      ? "Sign in" : "Create account";
    form.requestSubmit();
  }
}
if (token()) mount();
else bindLogin(document.querySelector<HTMLFormElement>(".auth form")!);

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
