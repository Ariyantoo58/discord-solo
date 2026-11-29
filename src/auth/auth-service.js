import crypto from "node:crypto";
import config from "../config.js";
import { q } from "../db/pool.js";
import log from "../log.js";
import { dummyHash, hashPassword, passwordProblems, safeEqualText, verifyPassword } from "./password.js";
import { createLoginLimiter } from "./rate-limit.js";

/**
 * The single owner's login, sessions and password. Sessions are server-side rows keyed by sha256(token); the token
 * only ever exists in the owner's cookie. Idle timeout + absolute expiry; logout and password change delete rows.
 */

export const limiter = createLoginLimiter({
  ipFailures: config.auth.ipFailures,
  ipWindowMs: config.auth.ipWindowMinutes * 60_000,
  globalPerHour: config.auth.globalFailuresPerHour,
});

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");
const idleMs = () => config.auth.idleMinutes * 60_000;

export class AuthError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

export async function getOwner() {
  const { rows } = await q("SELECT username, password_hash, password_changed_at FROM owner WHERE id = 1");
  return rows[0] || null;
}

/** Create or replace the owner (install-time only: scripts/set-owner.js). Kills every session. */
export async function setOwner(username, password) {
  const name = String(username || "").trim();
  // A username or an email address (the owner logs in with whichever was set at install).
  if (!/^[A-Za-z0-9._@+-]{3,64}$/.test(name)) throw new AuthError(400, "invalid_username");
  const problems = passwordProblems(password, { minLength: config.auth.minPasswordLength, username: name });
  if (problems.length) throw new AuthError(400, "weak_password", { problems });
  const hash = await hashPassword(password);
  await q(
    `INSERT INTO owner (id, username, password_hash) VALUES (1, $1, $2)
     ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, password_hash = EXCLUDED.password_hash,
       password_changed_at = now()`,
    [name, hash]
  );
  await q("DELETE FROM auth_session");
  return { username: name };
}

/** Verify credentials (rate limited) and open a session. Returns { token, expiresAt }. */
export async function login({ username, password, ip, userAgent }) {
  const gate = limiter.check(ip); // reserves this attempt synchronously
  if (!gate.ok) throw new AuthError(429, "too_many_attempts", { retryAfterSec: gate.retryAfterSec });
  let owner;
  let passOk;
  let nameOk;
  try {
    const slow = limiter.slowdownMs();
    if (slow) await new Promise((r) => setTimeout(r, slow));
    owner = await getOwner();
    nameOk = owner ? safeEqualText(String(username || "").trim(), owner.username) : false;
    // Always run one full scrypt verification, even for a wrong username or no owner (equal timing); at most a few
    // run at once.
    const hash = owner && nameOk ? owner.password_hash : await dummyHash();
    passOk = await limiter.withSlot(() => verifyPassword(String(password || ""), hash));
  } catch (error) {
    limiter.release(ip);
    throw error;
  }
  if (!owner || !nameOk || !passOk) {
    limiter.fail(ip);
    log.warn("[auth] login failed", { ip, ownerExists: Boolean(owner) });
    throw new AuthError(401, owner ? "invalid_credentials" : "no_owner");
  }
  limiter.succeed(ip);
  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + config.auth.maxHours * 3600_000);
  await q("DELETE FROM auth_session WHERE expires_at < now() OR last_seen_at < now() - make_interval(secs => $1)", [
    idleMs() / 1000,
  ]);
  await q("INSERT INTO auth_session (id_hash, expires_at, ip, user_agent) VALUES ($1, $2, $3, $4)", [
    sha256(token),
    expiresAt,
    ip || null,
    String(userAgent || "").slice(0, 300),
  ]);
  log.info("[auth] login ok", { ip });
  return { token, expiresAt };
}

/**
 * The session for a cookie token, or null. Touches last_seen_at (sliding idle timeout); an idle or expired session
 * is deleted on sight.
 */
export async function resolveSession(token) {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return null;
  const idHash = sha256(token);
  const { rows } = await q(
    `UPDATE auth_session SET last_seen_at = now()
      WHERE id_hash = $1 AND expires_at > now() AND last_seen_at > now() - make_interval(secs => $2)
      RETURNING id_hash, created_at, expires_at`,
    [idHash, idleMs() / 1000]
  );
  if (rows[0]) return { idHash, createdAt: rows[0].created_at, expiresAt: rows[0].expires_at };
  await q("DELETE FROM auth_session WHERE id_hash = $1", [idHash]);
  return null;
}

/** Like resolveSession, without touching last_seen_at (background refreshes must not keep a session alive). */
export async function peekSession(token) {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return null;
  const idHash = sha256(token);
  const { rows } = await q(
    `SELECT created_at, expires_at FROM auth_session
      WHERE id_hash = $1 AND expires_at > now() AND last_seen_at > now() - make_interval(secs => $2)`,
    [idHash, idleMs() / 1000]
  );
  return rows[0] ? { idHash, createdAt: rows[0].created_at, expiresAt: rows[0].expires_at } : null;
}

/** Is the session still valid? (no touch: an open websocket alone does not keep a session alive) */
export async function sessionStillValid(idHash) {
  const { rows } = await q(
    `SELECT 1 FROM auth_session
      WHERE id_hash = $1 AND expires_at > now() AND last_seen_at > now() - make_interval(secs => $2)`,
    [idHash, idleMs() / 1000]
  );
  return rows.length > 0;
}

export async function logout(token) {
  if (typeof token === "string" && token) await q("DELETE FROM auth_session WHERE id_hash = $1", [sha256(token)]);
}

/** Change the password: needs the current one; every OTHER session is closed. */
export async function changePassword({ currentPassword, newPassword, sessionIdHash, ip }) {
  const gate = limiter.check(ip);
  if (!gate.ok) throw new AuthError(429, "too_many_attempts", { retryAfterSec: gate.retryAfterSec });
  const owner = await getOwner();
  if (!owner) {
    limiter.release(ip);
    throw new AuthError(401, "no_owner");
  }
  if (!(await limiter.withSlot(() => verifyPassword(String(currentPassword || ""), owner.password_hash)))) {
    limiter.fail(ip);
    throw new AuthError(400, "wrong_current_password");
  }
  limiter.succeed(ip);
  const problems = passwordProblems(newPassword, { minLength: config.auth.minPasswordLength, username: owner.username });
  if (problems.length) throw new AuthError(400, "weak_password", { problems });
  if (await verifyPassword(String(newPassword), owner.password_hash)) throw new AuthError(400, "same_password");
  const hash = await hashPassword(newPassword);
  await q("UPDATE owner SET password_hash = $1, password_changed_at = now() WHERE id = 1", [hash]);
  await q("DELETE FROM auth_session WHERE id_hash <> $1", [sessionIdHash]);
  log.info("[auth] password changed");
}
