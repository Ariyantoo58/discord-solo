/**
 * Login throttling (in memory; a restart resets it, which an attacker cannot trigger).
 * - per IP: an attempt is RESERVED synchronously in check() (a burst of parallel requests cannot all pass before the
 *   first failure is counted); `ipFailures` failures (reserved ones included) inside `ipWindowMs` lock that IP for
 *   `ipWindowMs`, doubling on every further lock (capped at 24 h). A success clears the IP.
 * - global: more than `globalPerHour` failures in the last hour switch on a SLOWDOWN (every attempt waits
 *   `slowdownMs` before its password check) instead of a lock, so a distributed guess can never lock the owner out.
 * - concurrency: at most `maxConcurrent` password checks run at once (scrypt shares the libuv pool with the gateway
 *   and media work); more than `maxQueued` waiting attempts are refused at once.
 */
export function createLoginLimiter({
  ipFailures = 5,
  ipWindowMs = 15 * 60_000,
  globalPerHour = 30,
  slowdownMs = 2000,
  maxConcurrent = 2,
  maxQueued = 20,
  now = Date.now,
} = {}) {
  const ips = new Map(); // ip -> { failures: number[], pending, lockedUntil, locks }
  let globalFailures = [];
  let running = 0;
  const waiters = [];
  const MAX_LOCK_MS = 24 * 60 * 60_000;

  const entry = (ip) => {
    let e = ips.get(ip);
    if (!e) {
      e = { failures: [], pending: 0, lockedUntil: 0, locks: 0 };
      ips.set(ip, e);
    }
    return e;
  };

  const prune = (t) => {
    globalFailures = globalFailures.filter((x) => t - x < 60 * 60_000);
    if (ips.size > 10_000) {
      for (const [ip, e] of ips) {
        if (!e.pending && e.lockedUntil < t && e.failures.every((x) => t - x >= ipWindowMs)) ips.delete(ip);
      }
    }
  };

  return {
    /** Reserve an attempt for `ip`: { ok: true } (call fail / succeed / release once) or { ok: false, retryAfterSec }. */
    check(ip) {
      const t = now();
      prune(t);
      const e = entry(ip);
      if (e.lockedUntil > t) return { ok: false, retryAfterSec: Math.ceil((e.lockedUntil - t) / 1000) };
      e.failures = e.failures.filter((x) => t - x < ipWindowMs);
      if (e.failures.length + e.pending >= ipFailures) {
        return { ok: false, retryAfterSec: Math.ceil(ipWindowMs / 1000) };
      }
      if (waiters.length >= maxQueued) return { ok: false, retryAfterSec: 5 };
      e.pending += 1;
      return { ok: true };
    },
    /** Extra wait before a password check while a distributed guess is going on (0 normally). */
    slowdownMs() {
      prune(now());
      return globalFailures.length > globalPerHour ? slowdownMs : 0;
    },
    /** Run `fn` with at most maxConcurrent password checks at once. */
    async withSlot(fn) {
      if (running >= maxConcurrent) await new Promise((resolve) => waiters.push(resolve));
      running += 1;
      try {
        return await fn();
      } finally {
        running -= 1;
        waiters.shift()?.();
      }
    },
    fail(ip) {
      const t = now();
      const e = entry(ip);
      e.pending = Math.max(0, e.pending - 1);
      e.failures = e.failures.filter((x) => t - x < ipWindowMs);
      e.failures.push(t);
      if (e.failures.length >= ipFailures) {
        e.locks += 1;
        e.lockedUntil = t + Math.min(MAX_LOCK_MS, ipWindowMs * 2 ** (e.locks - 1));
        e.failures = [];
      }
      globalFailures.push(t);
    },
    succeed(ip) {
      const e = entry(ip);
      e.pending = Math.max(0, e.pending - 1);
      e.failures = [];
      e.locks = 0;
    },
    /** Give back a reservation without counting it (e.g. the request was invalid before any check). */
    release(ip) {
      const e = ips.get(ip);
      if (e) e.pending = Math.max(0, e.pending - 1);
    },
    reset() {
      ips.clear();
      globalFailures = [];
    },
  };
}
