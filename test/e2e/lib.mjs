// Shared helpers for the real-browser E2E runs: a throwaway DB, the app as a child process, the fake Discord + AI
// stub, heat checks. Nothing here can reach a real Discord: the app runs with SOLO_TEST_MODE=1 and every Discord
// origin points at the fake on 127.0.0.1.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// Screenshots go to E2E_SCREENS (a run's own folder); never over the deploy folder's dated originals by default.
export const SCREENS = process.env.E2E_SCREENS || path.join(ROOT, "runtime", "screens");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function dbPassword() {
  return fs.readFileSync(path.join(ROOT, ".env"), "utf8").match(/^SOLO_DB_PASSWORD=(.+)$/m)?.[1]?.trim() || "solo";
}

/** postgres://user:pw@host:port (no database): SOLO_TEST_PG (a throwaway Postgres), else the compose one. */
export function pgBase() {
  return (process.env.SOLO_TEST_PG || `postgres://solo:${encodeURIComponent(dbPassword())}@127.0.0.1:18611`).replace(/\/+$/, "");
}

export async function freshDatabase(name) {
  if (!/^discord_solo_[a-z0-9_]+$/.test(name) || name === "discord_solo") throw new Error("refusing that database name");
  const admin = new pg.Client({ connectionString: `${pgBase()}/discord_solo` });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  return `${pgBase()}/${name}`;
}

/** Wait while the CPU package is above `max` C (this Dell hard-freezes when hot). */
export async function coolDown(max = 85) {
  for (let i = 0; i < 30; i += 1) {
    let temp = 0;
    try {
      temp = Number(execFileSync("sensors", { encoding: "utf8" }).match(/Package id 0:\s+\+([\d.]+)/)?.[1] || 0);
    } catch {
      return;
    }
    if (temp <= max) return;
    console.log(`  (cooling down: package ${temp} C)`);
    await sleep(60_000);
  }
}

export function appEnv({ port, dbUrl, dataDir, fakeOrigin, aiUrl, aiKey, extra = {} }) {
  const fake = new URL(fakeOrigin);
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: "test",
    HOST: "127.0.0.1",
    PORT: String(port),
    PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
    DATABASE_URL: dbUrl,
    DATA_DIR: dataDir,
    WEB_DIR: path.join(ROOT, "web/dist"),
    SOLO_TEST_MODE: "1",
    SOLO_SECRET_KEY: "1".repeat(64),
    LOG_LEVEL: "info",
    DISCORD_ORIGIN: fakeOrigin,
    DISCORD_GATEWAY_HOSTS: fake.host,
    DISCORD_CDN_HOSTS: fake.host,
    DISCORD_CDN_ALLOW_HTTP: "true",
    BROWSER_HEADLESS: "true",
    BROWSER_CHANNEL: "chromium",
    AI_BASE_URL: aiUrl,
    AI_API_KEY: aiKey,
    READER_MIN_INTERVAL_MS: "15",
    READER_JITTER_MS: "10",
    READER_PAUSE_EVERY: "0",
    MEDIA_MAX_BYTES: String(5 * 1024 * 1024),
    EXPORT_MIN_FREE_BYTES: "0",
    ...extra,
  };
}

/** Start `node src/main.js` with env; resolves once it listens. Logs go to logFile. */
export async function startApp(env, logFile, { base = env.PUBLIC_ORIGIN, isReady = (r) => r.ok } = {}) {
  const out = fs.openSync(logFile, "a");
  const child = spawn("nice", ["-n", "10", process.execPath, "src/main.js"], { cwd: ROOT, env, stdio: ["ignore", out, out] });
  for (let i = 0; i < 100; i += 1) {
    if (child.exitCode !== null) throw new Error(`app exited early (${child.exitCode}); see ${logFile}`);
    try {
      const r = await fetch(`${base}/api/auth/state`);
      if (isReady(r)) return { child, base, stop: (signal = "SIGTERM") => stopChild(child, signal) };
    } catch {
      // not yet
    }
    await sleep(200);
  }
  child.kill("SIGKILL");
  throw new Error("app did not start");
}

export function stopChild(child, signal = "SIGTERM") {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode) return resolve();
    child.once("exit", () => resolve());
    child.kill(signal);
    setTimeout(() => child.kill("SIGKILL"), 15_000).unref();
  });
}

export function setOwner(env, username, password) {
  execFileSync(process.execPath, ["scripts/set-owner.js"], {
    cwd: ROOT,
    env: { ...env, SOLO_OWNER_USERNAME: username, SOLO_OWNER_PASSWORD: password },
    stdio: "pipe",
  });
}

export async function control(origin, op, body = {}) {
  const get = op === "state" || op === "world-summary" || op === "dm-panel" || op.startsWith("requests");
  const res = await fetch(`${origin}/_fake/control/${op}`, {
    method: get ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: get ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`control ${op} -> ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

export async function waitFor(fn, { timeoutMs = 30_000, everyMs = 250, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${label}${last instanceof Error ? `: ${last.message}` : ""}`);
}

export function makeChecker() {
  const results = [];
  return {
    results,
    pass(name, detail = "") {
      results.push({ name, ok: true, detail });
      console.log(`PASS ${name}${detail ? ` (${detail})` : ""}`);
    },
    fail(name, detail = "") {
      results.push({ name, ok: false, detail });
      console.log(`FAIL ${name}${detail ? ` (${detail})` : ""}`);
    },
    /** Run one step; a failed `critical` step stops the run (later steps would only time out). */
    async step(name, fn, { critical = false } = {}) {
      try {
        const detail = await fn();
        this.pass(name, typeof detail === "string" ? detail : "");
        return true;
      } catch (error) {
        this.fail(name, error?.stack?.split("\n").slice(0, 3).join(" | ") || String(error));
        if (critical) throw new Error(`critical step failed: ${name}`);
        return false;
      }
    },
  };
}
