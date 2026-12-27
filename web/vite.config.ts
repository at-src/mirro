import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import vercel from "./vercel.json";

// The Vercel deployment proxies HTTP but opens the socket directly on Caddy.
// Derive both from one public origin. Local and Compose builds use their host.
const gateway = vercel.rewrites.find((rule) => rule.source === "/api/:path*");
const realtimeOrigin = process.env.VERCEL === "1" && gateway
  ? new URL(gateway.destination).origin.replace(/^https:/, "wss:")
  : "";
const proxy = {
  "/api": { target: "http://127.0.0.1:8000" },
  "/ws/": { target: "ws://127.0.0.1:4000", ws: true },
  "/ws2/": {
    target: "ws://127.0.0.1:4001",
    ws: true,
    rewrite: (path: string) => path.replace("/ws2/", "/ws/"),
  },
};
// Only immutable application assets and the public HTML shell belong in the offline cache.
export default defineConfig({
  define: { "import.meta.env.VITE_REALTIME_ORIGIN": JSON.stringify(realtimeOrigin) },
  plugins: [
    react(),
    {
      name: "inline-initial-styles",
      apply: "build",
      transformIndexHtml: {
        order: "post",
        handler(html, { bundle }) {
          // The initial stylesheet is small. Serve it with the login form
          // so a slow asset request cannot block the first paint. Leave
          // lazy editor CSS and the fonts as independently cached files.
          return html.replace(/<link rel="stylesheet"[^>]*href="\/([^"]+)"[^>]*>/g, (tag, file) => {
            const css = bundle?.[file];
            return css?.type === "asset" ? `<style>${css.source}</style>` : tag;
          });
        },
      },
    },
    {
      name: "offline-shell",
      apply: "build",
      enforce: "post",
      generateBundle(_, bundle) {
        const assets = [
          "/",
          "/mark.svg",
          ...Object.keys(bundle)
            .filter((p) => p.startsWith("assets/"))
            .map((p) => "/" + p),
        ];
        this.emitFile({
          type: "asset",
          fileName: "sw.js",
          source: `
const cacheName='mirro-${Date.now()}'
const assets=${JSON.stringify(assets)}
self.addEventListener('install',event=>event.waitUntil(caches.open(cacheName).then(c=>
  c.addAll(assets.map(url=>new Request(url,{
    priority:'low',
    cache:url.startsWith('/assets/')?'force-cache':'reload'
  })))
)))
self.addEventListener('activate',event=>event.waitUntil((async()=>{
  for(const key of await caches.keys()) if(key.startsWith('mirro-') && key!==cacheName)await caches.delete(key)
  await self.clients.claim()
})()))
self.addEventListener('fetch',event=>{
  const url=new URL(event.request.url)
  if(url.origin!==location.origin||event.request.method!=='GET'||url.pathname.startsWith('/api/'))return
  const target=event.request.mode==='navigate'?'/':url.pathname
  if(assets.includes(target))event.respondWith(caches.open(cacheName).then(async c=>(await c.match(target))||fetch(event.request)))
})`,
        });
      },
    },
  ],
  server: { proxy },
  preview: { proxy },
});
