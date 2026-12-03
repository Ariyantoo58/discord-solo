import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);

const dashboard = "http://127.0.0.1:18610";
const existing = await fetch(`${dashboard}/api/auth/state`, { signal: AbortSignal.timeout(1_500) }).catch(() => null);
if (existing) {
  console.log(`Solo's dashboard port is already in use. Check ${dashboard} before starting another instance.`);
  process.exit(0);
}

const password = process.env.SOLO_DB_PASSWORD;
if (!password) throw new Error("Set SOLO_DB_PASSWORD in .env before starting Solo.");

const dockerContext = ["--context", "desktop-linux"];
const compose = [...dockerContext, "compose", "--project-name", "discord-solo", "--file", "docker-compose.yml"];
const engine = spawnSync("docker", [...dockerContext, "info", "--format", "{{.ServerVersion}}"], { stdio: "ignore" });
if (engine.error) throw engine.error;
if (engine.status !== 0) execFileSync("docker", ["desktop", "start", "--timeout", "120"], { stdio: "inherit" });
execFileSync("docker", [...compose, "up", "-d", "--wait", "--wait-timeout", "120", "db"], { stdio: "inherit" });

const binding = execFileSync("docker", [...compose, "port", "db", "5432"], { encoding: "utf8" }).trim();
if (binding !== "127.0.0.1:18611") throw new Error("Docker Postgres must publish port 5432 on 127.0.0.1:18611.");

const database = `postgres://solo:${encodeURIComponent(password)}@${binding}/discord_solo`;
const serverQuery = "SELECT extract(epoch FROM pg_postmaster_start_time())::text AS started_at";
const dockerStartedAt = execFileSync("docker", [...compose, "exec", "-T", "db", "psql", "-XAt", "-U", "solo", "-d", "discord_solo", "-c", serverQuery], {
  encoding: "utf8",
}).trim();
const client = new pg.Client({ connectionString: database, connectionTimeoutMillis: 4_000 });
try {
  await client.connect();
  const { rows } = await client.query(serverQuery);
  if (rows[0].started_at !== dockerStartedAt) throw new Error("Port 18611 is answering from a different PostgreSQL server.");
} finally {
  await client.end();
}

process.env.DATABASE_URL = database;
process.env.HOST = "127.0.0.1";
process.env.PORT = "18610";
process.env.PUBLIC_ORIGIN = `${dashboard},http://localhost:18610`;
process.env.COOKIE_SECURE = "false";
process.env.DATA_DIR = path.resolve(process.env.SOLO_WINDOWS_DATA_DIR || "runtime/discord-solo-preview/app-data");
process.env.BROWSER_CHANNEL = "chrome";
process.env.BROWSER_HEADLESS = "false";
process.env.TZ = process.env.SOLO_TZ || "Asia/Jakarta";

const localChrome = path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe");
if (!process.env.BROWSER_EXECUTABLE_PATH && existsSync(localChrome)) process.env.BROWSER_EXECUTABLE_PATH = localChrome;

if (process.argv.includes("--set-owner")) await import("./set-owner.js");
else await import("../src/main.js");
