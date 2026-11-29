// NEW (B2, 2026-11-24). Chrome marks a profile as in use with three symlinks in the profile dir: SingletonLock ->
// "<hostname>-<pid>", SingletonSocket and SingletonCookie. A Chrome that is SIGKILLed leaves them behind. Chrome takes
// over a stale lock of the SAME hostname by itself (its pid is gone), but refuses one that names another hostname
// ("the profile appears to be in use by another computer"), and a container gets a new hostname whenever it is
// recreated. Same rule as upstream discord-servers src/services/browser/chrome-singleton.js (remove the links only
// when no process uses the profile; only symlinks, never a regular file), plus one Solo-specific switch:
// allowForeignHost (BROWSER_RECLAIM_FOREIGN_LOCK=true in the Docker image's compose file), because there the profile
// lives on a volume that only this app's single container mounts, so another hostname can only be an older container
// of this same app that is gone.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listOwnedBrowserProcesses } from "./owned-processes.js";

export const SINGLETON_NAMES = Object.freeze(["SingletonLock", "SingletonSocket", "SingletonCookie"]);

/** "host-name-1234" -> { hostname: "host-name", pid: 1234 } (Chrome writes "<hostname>-<pid>"), else null. */
export function parseLockTarget(target) {
  const match = /^(.*)-([1-9]\d*)$/.exec(String(target || ""));
  return match?.[1] ? { hostname: match[1], pid: Number(match[2]) } : null;
}

/**
 * Remove a stale Chrome profile lock before a launch. Never throws for an ordinary outcome; returns
 *   { reclaimed: true, removed: [...names], owner }                 the links were stale and are gone
 *   { reclaimed: false, reason: "no_lock" }                          nothing to do
 *   { reclaimed: false, reason: "profile_in_use", pids }             a Chrome of ours uses the profile: untouched
 *   { reclaimed: false, reason: "foreign_host", owner }              another hostname, and that is not allowed here
 *   { reclaimed: false, reason: "not_a_symlink", name }              something that is not Chrome's: untouched
 */
export async function reclaimStaleProfileLock(
  userDataDir,
  { hostname = os.hostname(), procRoot = "/proc", allowForeignHost = false, listOwned = listOwnedBrowserProcesses } = {}
) {
  const dir = path.resolve(String(userDataDir || ""));
  const entries = [];
  for (const name of SINGLETON_NAMES) {
    const entryPath = path.join(dir, name);
    let stat;
    try {
      stat = await fs.lstat(entryPath);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    if (!stat.isSymbolicLink()) return { reclaimed: false, reason: "not_a_symlink", name };
    entries.push({ name, path: entryPath, target: await fs.readlink(entryPath).catch(() => "") });
  }
  if (!entries.length) return { reclaimed: false, reason: "no_lock" };
  const lock = entries.find((e) => e.name === "SingletonLock");
  const owner = lock ? parseLockTarget(lock.target) : null;
  // Fail closed (as upstream): a lock we cannot read, or a process list we cannot read, leaves everything in place.
  if (lock && !owner) return { reclaimed: false, reason: "lock_target_unreadable", target: lock.target };
  try {
    await fs.readdir(procRoot);
  } catch {
    return { reclaimed: false, reason: "process_scan_unavailable" };
  }
  // Any Chrome of ours (same --user-data-dir, visible in our /proc) means the profile is live: never touch it.
  const owned = await listOwned(dir, { procRoot });
  if (owned.length) return { reclaimed: false, reason: "profile_in_use", pids: owned.map((p) => p.pid), owner };
  if (owner && owner.hostname !== hostname && !allowForeignHost) return { reclaimed: false, reason: "foreign_host", owner };
  const removed = [];
  for (const entry of entries) {
    try {
      await fs.unlink(entry.path);
      removed.push(entry.name);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return { reclaimed: true, removed, owner };
}
