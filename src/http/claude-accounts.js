import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Router } from "express";
import { ClaudeError, claudeAuthStatus, claudeLoginCommand, claudeProfilePath, launchClaudeLogin } from "../ai/claude-cli.js";
import { q } from "../db/pool.js";
import { asyncRoute, HttpError } from "./middleware.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const loginTtlMs = 8 * 60_000;
const selectAccount = "id, label, email, status, checked_at, last_used_at";

async function getAccount(id) {
  if (!uuid.test(id)) throw new HttpError(400, "claude_invalid_account");
  const { rows } = await q(`SELECT ${selectAccount} FROM claude_account WHERE id = $1`, [id]);
  if (!rows[0]) throw new HttpError(404, "claude_account_missing");
  return rows[0];
}

const claudeRoute = (fn) => asyncRoute(async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error instanceof ClaudeError) throw new HttpError(error.status, error.code);
    throw error;
  }
});

export function createClaudeAccounts() {
  const api = Router();
  const sessions = new Map();
  let stopping = false;

  function display(row) {
    return {
      id: row.id,
      label: row.label,
      email: row.email,
      status: sessions.has(row.id) ? "logging_in" : row.status,
      lastCheckedAt: row.checked_at,
      lastUsedAt: row.last_used_at,
    };
  }

  async function remove(entry) {
    if (entry.closing) return entry.closing;
    clearTimeout(entry.timer);
    entry.closing = Promise.resolve(entry.run?.close()).finally(() => sessions.delete(entry.accountId));
    return entry.closing;
  }

  function getSession(accountId, sessionId) {
    const entry = sessions.get(accountId);
    if (!entry || entry.sessionId !== sessionId || entry.closing || entry.expiresAt <= Date.now()) {
      throw new HttpError(410, "claude_login_expired");
    }
    return entry;
  }

  async function check(account, session) {
    const dir = claudeProfilePath(account.id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const auth = await claudeAuthStatus(dir);
    if (session) getSession(account.id, session.sessionId);
    const status = auth.loggedIn ? "active" : account.status === "pending" ? "pending" : "expired";
    const { rows } = await q(
      `UPDATE claude_account SET status = $2, email = coalesce($3, email), checked_at = now()
       WHERE id = $1 RETURNING ${selectAccount}`,
      [account.id, status, auth.loggedIn ? auth.email : null]
    );
    return rows[0];
  }

  api.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  api.get("/", claudeRoute(async (_req, res) => {
    const { rows } = await q(`SELECT ${selectAccount} FROM claude_account ORDER BY created_at, id`);
    res.json({ accounts: rows.map(display) });
  }));
  api.post("/", claudeRoute(async (req, res) => {
    const label = req.body?.label;
    if (label !== undefined && (typeof label !== "string" || label.trim().length > 100 || label.includes("\0"))) {
      throw new HttpError(400, "claude_invalid_label");
    }
    const { rows } = await q(
      `INSERT INTO claude_account (id, label) VALUES ($1, $2) RETURNING ${selectAccount}`,
      [randomUUID(), label?.trim() || null]
    );
    res.status(201).json(display(rows[0]));
  }));
  api.post("/:id/login/start", claudeRoute(async (req, res) => {
    const { id } = await getAccount(req.params.id);
    const dir = claudeProfilePath(id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (stopping) throw new HttpError(503, "shutting_down");
    let entry = sessions.get(id);
    if (entry?.closing) throw new HttpError(409, "claude_account_busy");
    if (!entry) {
      const run = process.platform === "win32" ? launchClaudeLogin(dir) : null;
      entry = {
        accountId: id,
        sessionId: randomUUID(),
        expiresAt: Date.now() + loginTtlMs,
        run,
        timer: setTimeout(() => void remove(entry), loginTtlMs).unref(),
      };
      sessions.set(id, entry);
      void run?.done.then((result) => { entry.exitCode = result; });
    }
    try {
      await entry.run?.ready;
    } catch (error) {
      await remove(entry);
      throw error;
    }
    res.json({
      sessionId: entry.sessionId,
      expiresAt: new Date(entry.expiresAt),
      command: entry.run ? null : claudeLoginCommand(dir),
    });
  }));
  api.post("/:id/login/complete", claudeRoute(async (req, res) => {
    const account = await getAccount(req.params.id);
    const entry = getSession(account.id, req.body?.sessionId);
    if (entry.run && entry.exitCode === undefined) throw new HttpError(408, "claude_login_pending");
    if (entry.run && entry.exitCode !== 0) {
      await remove(entry);
      throw new HttpError(409, "claude_login_failed");
    }
    const checked = await check(account, entry);
    if (checked.status !== "active") {
      if (!entry.run) throw new HttpError(408, "claude_login_pending");
      await remove(entry);
      throw new HttpError(409, "claude_login_failed");
    }
    await remove(entry);
    res.json(display(checked));
  }));
  api.post("/:id/login/cancel", claudeRoute(async (req, res) => {
    const { id } = await getAccount(req.params.id);
    await remove(getSession(id, req.body?.sessionId));
    res.json({ cancelled: true });
  }));
  api.post("/:id/check", claudeRoute(async (req, res) => {
    const account = await getAccount(req.params.id);
    if (sessions.has(account.id)) throw new HttpError(409, "claude_account_busy");
    res.json(display(await check(account)));
  }));

  return {
    api,
    close() {
      stopping = true;
      return Promise.all([...sessions.values()].map(remove));
    },
  };
}
