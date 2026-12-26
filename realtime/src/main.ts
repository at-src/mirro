import { createRealtime } from "./server.js"

const service = await createRealtime({
  database: process.env.DATABASE_URL!,
  redis: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
  api: process.env.API_URL ?? "http://127.0.0.1:8000",
  secret: process.env.INTERNAL_SECRET!,
})
const port = Number(process.env.PORT ?? 4000)
service.server.listen(port, process.env.RT_BIND ?? "0.0.0.0", () => console.log("Realtime listening", port, service.instance))
for (const signal of ["SIGINT","SIGTERM"]) process.once(signal, () => { void service.close() })
