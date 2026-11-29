import pg from "pg";
import config from "../config.js";
import log from "../log.js";

// int8 (bigint) stays a string: Discord snowflakes do not fit a JS number.
pg.types.setTypeParser(20, (v) => v);
// bigint[] -> string[]
pg.types.setTypeParser(1016, (v) => (v === null ? null : pg.types.arrayParser.create(v, (x) => x).parse()));

let pool = null;

/** The shared pool (created on first use). */
export function db() {
  if (!pool) {
    pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10, idleTimeoutMillis: 30_000 });
    pool.on("error", (error) => log.error("[db] idle client error", { error }));
  }
  return pool;
}

/** Run `fn(client)` inside a transaction; rolls back on throw. */
export async function tx(fn) {
  const client = await db().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Shorthand for a one-off query on the pool. */
export function q(text, params) {
  return db().query(text, params);
}

export async function closeDb() {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end();
  }
}
