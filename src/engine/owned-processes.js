// Adapted from discord-servers @ 6fb48947: src/services/browser/owned-browser-processes.js (verbatim logic) +
// extractUserDataDir from src/services/monitoring/proc-metrics.js:74-92 (inlined; the metrics module is not vendored).
// Kills ONLY the Chrome processes started with this exact --user-data-dir, checked by pid + start time.
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const USER_DATA_DIR_FLAG = "--user-data-dir=";

export function extractUserDataDir(raw) {
  if (!raw) return null;
  for (const token of raw.split("\0")) {
    if (token.startsWith(USER_DATA_DIR_FLAG)) {
      const value = token.slice(USER_DATA_DIR_FLAG.length);
      if (value) return value;
    }
  }
  const start = raw.indexOf(USER_DATA_DIR_FLAG);
  if (start === -1) return null;
  const rest = raw.slice(start + USER_DATA_DIR_FLAG.length);
  const end = rest.search(/ --|\0/);
  const value = (end === -1 ? rest : rest.slice(0, end)).trim();
  return value || null;
}

const normalizePath = (value) => path.resolve(String(value || ""));

function assertScopedProfilePath(userDataDir) {
  const resolved = normalizePath(userDataDir);
  const root = path.parse(resolved).root;
  if (!userDataDir || resolved === root || path.dirname(resolved) === root) {
    throw new Error("browser_profile_path_not_scoped");
  }
  return resolved;
}

async function readStartTime(procRoot, pid) {
  const raw = await fs.readFile(path.join(procRoot, String(pid), "stat"), "utf8").catch(() => null);
  if (!raw) return null;
  const close = raw.lastIndexOf(")");
  if (close < 0) return null;
  const fields = raw
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  return fields[19] || null;
}

export async function listOwnedBrowserProcesses(userDataDir, { procRoot = "/proc" } = {}) {
  const profilePath = assertScopedProfilePath(userDataDir);
  const entries = await fs.readdir(procRoot, { withFileTypes: true }).catch(() => []);
  const owned = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const pid = Number(entry.name);
    const raw = await fs.readFile(path.join(procRoot, entry.name, "cmdline"), "utf8").catch(() => null);
    if (!raw) continue;
    const processProfile = extractUserDataDir(raw);
    if (!processProfile || normalizePath(processProfile) !== profilePath) continue;
    const startTime = await readStartTime(procRoot, pid);
    if (startTime) owned.push({ pid, startTime });
  }
  return owned;
}

export async function terminateOwnedBrowserProcesses(
  userDataDir,
  {
    platform = process.platform,
    procRoot = "/proc",
    graceMs = 2000,
    signalProcess = (pid, signal) => process.kill(pid, signal),
  } = {}
) {
  if (platform !== "linux") return { supported: false, terminated: [], killed: [] };
  const owned = await listOwnedBrowserProcesses(userDataDir, { procRoot });
  const stillOwned = async ({ pid, startTime }) => (await readStartTime(procRoot, pid)) === startTime;
  const terminated = [];
  const killed = [];
  for (const processInfo of owned) {
    if (!(await stillOwned(processInfo))) continue;
    try {
      signalProcess(processInfo.pid, "SIGTERM");
      terminated.push(processInfo.pid);
    } catch (error) {
      if (error?.code !== "ESRCH") throw error;
    }
  }
  const deadline = Date.now() + Math.max(0, graceMs);
  while (Date.now() < deadline) {
    const survivors = [];
    for (const processInfo of owned) {
      if (await stillOwned(processInfo)) survivors.push(processInfo);
    }
    if (!survivors.length) return { supported: true, terminated, killed };
    await delay(Math.min(100, Math.max(1, deadline - Date.now())));
  }
  for (const processInfo of owned) {
    if (!(await stillOwned(processInfo))) continue;
    try {
      signalProcess(processInfo.pid, "SIGKILL");
      killed.push(processInfo.pid);
    } catch (error) {
      if (error?.code !== "ESRCH") throw error;
    }
  }
  return { supported: true, terminated, killed };
}
