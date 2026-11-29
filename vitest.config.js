import fs from "node:fs";
import { defineConfig } from "vitest/config";

// The integration tests run against the compose Postgres (127.0.0.1:18611) in their own database discord_solo_test,
// never the app database. The password comes from .env (never printed). SOLO_TEST_PG (postgres://user:pw@host:port,
// no database) points them at another, throwaway Postgres instead (one that has a database discord_solo to connect to).
function dbPassword() {
  try {
    return fs.readFileSync(new URL("./.env", import.meta.url), "utf8").match(/^SOLO_DB_PASSWORD=(.+)$/m)?.[1]?.trim() || "solo";
  } catch {
    return "solo";
  }
}
const pgBase = (process.env.SOLO_TEST_PG || `postgres://solo:${encodeURIComponent(dbPassword())}@127.0.0.1:18611`).replace(/\/+$/, "");

export default defineConfig({
  test: {
    include: ["test/unit/**/*.test.js", "test/integration/**/*.test.js"],
    environment: "node",
    pool: "forks",
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
    env: {
      LOG_LEVEL: "error",
      SOLO_TEST_MODE: "1",
      DATABASE_URL: `${pgBase}/discord_solo_test`,
      ADMIN_DATABASE_URL: `${pgBase}/discord_solo`,
      DATA_DIR: "./runtime/test-data",
      DISCORD_CDN_ALLOW_HTTP: "true",
      // the export-pipeline test runs its fake Discord on this fixed port
      DISCORD_CDN_HOSTS: "127.0.0.1:18650",
      DISCORD_ORIGIN: "http://127.0.0.1:18650",
      DISCORD_ALLOW_PRIVATE_HOSTS: "true",
      MEDIA_MAX_BYTES: String(5 * 1024 * 1024),
      AI_BASE_URL: "http://127.0.0.1:18651",
      AI_API_KEY: "stub-key-not-secret",
      SOLO_SECRET_KEY: "0".repeat(64),
      PUBLIC_ORIGIN: "http://127.0.0.1:18690",
      AUTO_START_REALTIME: "false",
    },
  },
});
