import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import log from "../log.js";
import { closeDb, db } from "./pool.js";

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");
const LOCK_KEY = 4_610_018_611; // advisory lock id (any constant)

/** Apply every migrations/NNN_*.sql not applied yet, in order, each in its own transaction, under an advisory lock. */
export async function migrate({ pool = db() } = {}) {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
    );
    const applied = new Set((await client.query("SELECT version FROM schema_migrations")).rows.map((r) => r.version));
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
      .sort();
    const done = [];
    for (const file of files) {
      const version = file.slice(0, 3);
      if (applied.has(version)) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
        await client.query("COMMIT");
        done.push(file);
        log.info("[migrate] applied", { file });
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw new Error(`migration ${file} failed: ${error.message}`);
      }
    }
    return done;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
    client.release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  migrate()
    .then((done) => {
      log.info("[migrate] up to date", { applied: done.length });
      return closeDb();
    })
    .catch(async (error) => {
      log.error("[migrate] failed", { error });
      await closeDb().catch(() => {});
      process.exitCode = 1;
    });
}
