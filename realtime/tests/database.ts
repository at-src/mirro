import type { TestContext } from "node:test"
import { randomUUID } from "node:crypto"
import { Pool } from "pg"

// A fresh schema allows rerunning isolated tests even after API migrations.
export async function databaseFixture(t: TestContext) {
  const uri = new URL(process.env.TEST_DATABASE_URL!)
  const host = new Pool({connectionString:uri.toString()})
  const schema = "rt_test_" + randomUUID().replaceAll("-", "")
  await host.query("CREATE SCHEMA " + schema)
  uri.searchParams.set("options", "-c search_path=" + schema)
  const db = new Pool({connectionString:uri.toString()})
  t.after(async () => {
    await db.end()
    try { await host.query("DROP SCHEMA " + schema + " CASCADE") }
    finally { await host.end() }
  })
  return {db, database:uri.toString()}
}
