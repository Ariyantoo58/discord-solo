import fs from "node:fs";
import pg from "pg";

/**
 * Drop and recreate the throwaway database discord_solo_test (never the app database). Called by each integration
 * file before its first query, so unit-only runs never touch Postgres (review #24). The admin connection is the one
 * vitest.config.js hands over (ADMIN_DATABASE_URL: the compose Postgres, or SOLO_TEST_PG's throwaway one).
 */
export async function recreateTestDb() {
  let url = process.env.ADMIN_DATABASE_URL;
  if (!url) {
    let pw = "solo";
    try {
      pw = fs.readFileSync(new URL("../../.env", import.meta.url), "utf8").match(/^SOLO_DB_PASSWORD=(.+)$/m)?.[1]?.trim() || pw;
    } catch {
      // default
    }
    url = `postgres://solo:${encodeURIComponent(pw)}@127.0.0.1:18611/discord_solo`;
  }
  if (!/\/discord_solo$/.test(url)) throw new Error("the admin connection must be the maintenance database discord_solo");
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query("DROP DATABASE IF EXISTS discord_solo_test WITH (FORCE)");
    await admin.query("CREATE DATABASE discord_solo_test");
  } finally {
    await admin.end();
  }
}
