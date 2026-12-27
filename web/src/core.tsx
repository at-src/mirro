import { useQuery, QueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { X } from "lucide-react";

export type User = { id: string; name: string; email: string };
export type Role = "owner" | "editor" | "viewer" | "commenter";
export type Member = { id: string; name: string; role: Role };
export type Board = {
  id: string;
  name: string;
  role: Role;
  workspace_id: string;
  created_at: string;
  updated_at: string;
};
export const query = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: 500 } },
});
// Keep just the two dashboard lists in this tab while a board is open,
// including sessions longer than React Query's five-minute GC interval.
export const dashboardPaths = ["/workspaces", "/boards"];
for (const path of dashboardPaths) query.setQueryDefaults([path], { gcTime: Infinity });

export function rememberBoard(board: Board) {
  // A list request started before the mutation must not overwrite its result.
  void query.cancelQueries({queryKey: ["/boards"]});
  query.setQueryData<{ boards: Board[] }>(["/boards"], (old) => old && ({
    boards: [board, ...old.boards.filter(b => b.id !== board.id)],
  }));
}
export function token() {
  return sessionStorage.getItem("token") || localStorage.getItem("token") || "";
}
export function logout() {
  sessionStorage.removeItem("token");
  localStorage.removeItem("token");
  location.replace("/");
}
export function toast(message: string) {
  window.dispatchEvent(new CustomEvent("notice", { detail: message }));
}
export function report(e: unknown) {
  toast(e instanceof Error ? e.message : String(e));
}
export function Notices() {
  const [text, set] = useState("");
  useEffect(() => {
    let timer: number;
    function notice(e: Event) {
      set((e as CustomEvent).detail);
      clearTimeout(timer);
      timer = window.setTimeout(() => set(""), 4500);
    }
    window.addEventListener("notice", notice);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("notice", notice);
    };
  }, []);
  return text ? (
    <div role="status" className="notice" onClick={() => set("")}>
      {text}
    </div>
  ) : null;
}
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}
export async function api<T = unknown>(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
  idempotencyKey?: string,
  signal?: AbortSignal,
): Promise<T> {
  const headers: Record<string, string> = {};
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  if (token()) headers.Authorization = "Bearer " + token();
  const data = body instanceof FormData ? body : JSON.stringify(body);
  if (typeof data === "string") headers["Content-Type"] = "application/json";
  const send = () =>
    fetch("/api" + path, {
      method,
      headers,
      body: data,
      cache: "no-store",
      signal,
    });
  // Only requests with a server-side idempotency key can replay an ambiguous response.
  const first = await send().catch((error) => {
    if (!idempotencyKey || !(error instanceof TypeError)) throw error;
    return null;
  });
  let res = first;
  if (!res || (idempotencyKey && [502, 503, 504].includes(res.status))) {
    await res?.body?.cancel().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 400));
    res = await send();
  }
  const value = await res.json().catch(() => {
    signal?.throwIfAborted();
    return null;
  });
  if (!res.ok) {
    if (res.status === 401 && path === "/me") logout();
    const detail = value?.detail;
    throw new ApiError(
      typeof detail === "string"
        ? detail
        : detail?.[0]?.msg || "Request failed (" + res.status + ")",
      res.status,
    );
  }
  return value;
}
export function useData<T>(path: string, interval?: number, enabled = true) {
  return useQuery({
    queryKey: [path],
    queryFn: () => api<T>(path),
    refetchInterval: interval,
    refetchIntervalInBackground: path==="/notifications" || path.endsWith("/comments"),
    enabled,
  });
}
export const refresh = (key: string) =>
  query.invalidateQueries({ queryKey: [key] });
export function Logo() {
  return (
    <a className="logo" href="/" data-route>
      <img width="32" src="/mark.svg" alt="" />
      mirro
    </a>
  );
}
export function Avatar({ name, color }: { name: string; color?: string }) {
  return (
    <span className="avatar" style={{ backgroundColor: color }} title={name}>
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}
export function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [close]);
  return (
    <div
      className="veil"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <section role="dialog" aria-label={title} className="dialog">
        <header>
          <h2>{title}</h2>
          <button aria-label="Close" onClick={close}>
            <X />
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}
export function Roles({
  value,
  change,
  disabled,
}: {
  value: string;
  change: (v: string) => void;
  disabled?: boolean;
}) {
  return (
    <select
      aria-label="Role"
      disabled={disabled}
      value={value}
      onChange={(e) => change(e.target.value)}
    >
      {["editor", "commenter", "viewer"].map((r) => (
        <option key={r}>{r}</option>
      ))}
    </select>
  );
}
export function ErrorBox({ error }: { error: unknown }) {
  return error ? (
    <p role="alert" className="error">
      {error instanceof Error ? error.message : String(error)}
    </p>
  ) : null;
}
