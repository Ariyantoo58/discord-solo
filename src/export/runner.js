// Export jobs: one at a time, in the background, resumable. A job's state lives in export_job + export_cursor +
// media, so a restart re-queues a running job and it continues from its checkpoints; the build is always redone
// (it is derived from the DB).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import config from "../config.js";
import { q } from "../db/pool.js";
import { ACCOUNT_FLAG_CODES } from "../engine/reader.js";
import log from "../log.js";
import { STORE_ALL_SINCE_SETTING } from "../monitor/catchup.js";
import { getAccount } from "../store/discord-store.js";
import { getSetting } from "../store/settings.js";
import { BrowserExportHistory } from "./browser-history.js";
import { buildArchive } from "./build.js";
import { blockError, ExportAborted, estimateExport, mediaPhase, messagesPhase, paceMsOf, pruneVoiceCursors, snapshotPhase, threadsPhase } from "./harvest.js";

const xlog = log.child("[export-runner]");
const PHASES = ["snapshot", "threads", "messages", "media", "build"];
const TRANSIENT = new Set(["no_page", "no_token", "transport_failed", "server_error", "rate_limited", "discord_not_connected"]);
// B6: an export whose minimal estimate is above this many Discord calls needs the owner's explicit confirm; so does
// any window longer than CONFIRM_ABOVE_DAYS (or with no start: the full history).
export const CONFIRM_ABOVE_CALLS = 1000;
export const CONFIRM_ABOVE_DAYS = 90;

const bad = (code) => Object.assign(new Error(code), { status: 400, code });

/**
 * The default reads the first batch of each DM. Servers and full history are explicit choices.
 *   scope:   "latest" (default) | "recent" (`days`) | "range" (`from` / `to`) | "all" (full history, confirm)
 *   servers: "none" (default) | "selected" (`guildIds`) | "all" (confirm)
 */
export function validateOptions(input = {}, { now = Date.now() } = {}) {
  // R2: message requests and spam requests are not in the Direct Messages panel: only with an explicit opt-in.
  const out = { includeMedia: input.includeMedia !== false, includeDms: input.includeDms !== false, includeRequests: input.includeRequests === true };
  // "Export semua" (the one-click everything export) is remembered on the job for its description.
  if (input.preset === "everything") out.preset = "everything";
  const date = (v, name) => {
    if (v === undefined || v === null || v === "") return null;
    const d = new Date(v);
    if (Number.isNaN(d.getTime()) || d.getFullYear() < 2015 || d.getFullYear() > 2100) throw bad(`invalid_${name}`);
    return d.toISOString();
  };
  const scope = input.scope ?? (input.days != null ? "recent" : "latest");
  if (!["latest", "recent", "range", "all"].includes(scope)) throw bad("invalid_scope");
  out.scope = scope;
  if (scope === "recent") {
    const days = Number(input.days ?? config.exporter.defaultDays);
    if (!Number.isInteger(days) || days < 1 || days > 3650) throw bad("invalid_days");
    // More than CONFIRM_ABOVE_DAYS of history is a big read too (review 2026-11-24).
    if (days > CONFIRM_ABOVE_DAYS && input.confirm !== true) throw bad("confirm_required");
    out.days = days;
    out.from = new Date(now - days * 86_400_000).toISOString();
  } else if (scope === "range") {
    out.from = date(input.from, "from");
    out.to = date(input.to, "to");
    if (!out.from && !out.to) throw bad("range_needs_a_date");
    if (out.from && out.to && out.from > out.to) throw bad("from_after_to");
    // A range with no start = everything up to "to" = the full history: the same confirm (review 2026-11-24).
    if (!out.from && input.confirm !== true) throw bad("confirm_required");
    if (out.from && Date.parse(out.to || new Date(now).toISOString()) - Date.parse(out.from) > CONFIRM_ABOVE_DAYS * 86_400_000 && input.confirm !== true) {
      throw bad("confirm_required");
    }
  } else if (scope === "all" && input.confirm !== true) {
    throw bad("confirm_required");
  }
  const servers = input.servers ?? (Array.isArray(input.guildIds) ? "selected" : "none");
  if (!["none", "selected", "all"].includes(servers)) throw bad("invalid_servers");
  out.servers = servers;
  if (servers === "none") out.guildIds = [];
  else if (servers === "selected") {
    out.guildIds = [...new Set((Array.isArray(input.guildIds) ? input.guildIds : []).map(String).filter((v) => /^\d{1,25}$/.test(v)))].slice(0, 500);
    if (!out.guildIds.length) throw bad("no_servers_selected");
  } else if (input.confirm !== true) {
    throw bad("confirm_required");
  }
  if (!out.includeDms && servers === "none") throw bad("nothing_selected");
  if (input.confirm === true) out.confirmed = true;
  return out;
}

export class ExportRunner {
  constructor({ session, hub, history = new BrowserExportHistory({ browser: session.browser, reader: session.reader }) }) {
    this.session = session;
    this.hub = hub;
    this.history = history;
    this.current = null; // { id, controller }
    this._kicking = false;
    this._shuttingDown = false;
    this._runPromise = null;
    this._wakeTimer = null;
  }

  /** App shutdown (B2): stop the running job WITHOUT marking it cancelled; the next start resumes it. */
  async shutdown({ timeoutMs = 5_000 } = {}) {
    this._shuttingDown = true;
    clearTimeout(this._wakeTimer);
    if (!this.current) return;
    this.current.controller.abort();
    await Promise.race([this._runPromise?.catch(() => {}), new Promise((r) => setTimeout(r, timeoutMs).unref())]);
  }

  /** What a job with these options would read (no Discord call), and how long that takes at the read caps. */
  async estimate(input) {
    const options = validateOptions({ ...input, confirm: true });
    return this._estimate(options);
  }

  async _estimate(options) {
    const reader = this.session?.reader;
    const usage = typeof reader?.budgetUsage === "function" ? reader.budgetUsage() : null;
    const since = await getSetting(STORE_ALL_SINCE_SETTING).catch(() => null);
    const account = await getAccount();
    return estimateExport(options, {
      accountId: account.discord_user_id || null,
      caps: usage ? { exportPerHour: usage.exportPerHour, exportPerDay: usage.exportPerDay } : null,
      paceMs: paceMsOf(reader?.pacing || config.reader),
      observationSince: since?.at || null,
    });
  }

  _readerBlocked() {
    const blocked = this.session?.reader?.blocked;
    if (blocked) throw Object.assign(new Error("reader_blocked"), { status: 409, code: "reader_blocked", block: blocked });
  }

  async resumeOnBoot() {
    const { rowCount } = await q("UPDATE export_job SET status = 'queued', updated_at = now() WHERE status = 'running'");
    if (rowCount) xlog.info("re-queued interrupted export(s)", { count: rowCount });
    // Partial files of interrupted builds are garbage: the build restarts from the DB.
    for (const f of fs.existsSync(config.exportDir) ? fs.readdirSync(config.exportDir) : []) {
      if (/^[0-9a-f-]{36}\.zip\.partial$/.test(f)) fs.rmSync(path.join(config.exportDir, f), { force: true });
    }
    this.kick();
  }

  async create(input) {
    const options = validateOptions(input);
    this._readerBlocked();
    const estimate = await this._estimate(options);
    if (estimate.minCalls > CONFIRM_ABOVE_CALLS && input?.confirm !== true) {
      throw Object.assign(new Error("confirm_required"), { status: 400, code: "confirm_required", estimate });
    }
    options.estimate = estimate;
    const { rows: active } = await q("SELECT id FROM export_job WHERE status IN ('queued', 'running')");
    if (active.length) throw Object.assign(new Error("export_already_running"), { status: 409, code: "export_already_running" });
    const id = crypto.randomUUID();
    await q("INSERT INTO export_job (id, status, phase, options, progress) VALUES ($1, 'queued', 'snapshot', $2, $3)", [
      id,
      JSON.stringify(options),
      JSON.stringify({ phase: "snapshot", messages: 0, channelsDone: 0 }),
    ]);
    this.kick();
    return this.get(id);
  }

  async get(id) {
    const { rows } = await q(
      `SELECT id, status, phase, options, progress, error, zip_name, zip_bytes, zip_sha256, created_at, started_at, finished_at
         FROM export_job WHERE id = $1`,
      [id]
    );
    return rows[0] || null;
  }

  async list(limit = 20) {
    const { rows } = await q(
      `SELECT id, status, phase, options, progress, error, zip_name, zip_bytes, zip_sha256, created_at, started_at, finished_at
         FROM export_job ORDER BY created_at DESC LIMIT $1`,
      [limit]
    );
    return rows;
  }

  async cancel(id) {
    if (this.current?.id === id) {
      this.current.controller.abort();
      return true;
    }
    const { rowCount } = await q(
      "UPDATE export_job SET status = 'cancelled', finished_at = now(), updated_at = now() WHERE id = $1 AND status = 'queued'",
      [id]
    );
    return rowCount > 0;
  }

  /** Continue a failed / cancelled job from its checkpoints. */
  async resume(id) {
    this._readerBlocked();
    const { rowCount } = await q(
      `UPDATE export_job SET status = 'queued', error = NULL, finished_at = NULL, updated_at = now(),
         progress = progress - 'autoRetries' - 'retryAt'
       WHERE id = $1 AND status IN ('failed', 'cancelled')`,
      [id]
    );
    const { rows: active } = await q("SELECT count(*)::int AS n FROM export_job WHERE status IN ('queued', 'running')");
    if (rowCount && active[0].n > 1) {
      await q("UPDATE export_job SET status = 'failed' WHERE id = $1", [id]);
      throw Object.assign(new Error("export_already_running"), { status: 409, code: "export_already_running" });
    }
    if (rowCount) this.kick();
    return rowCount > 0;
  }

  /** Delete a finished job and its zip. */
  async remove(id) {
    const job = await this.get(id);
    if (!job) return false;
    if (["queued", "running"].includes(job.status)) throw Object.assign(new Error("job_active"), { status: 409, code: "job_active" });
    fs.rmSync(path.join(config.exportDir, `${id}.zip`), { force: true });
    await q("DELETE FROM export_job WHERE id = $1", [id]);
    return true;
  }

  zipPathFor(job) {
    const file = path.join(config.exportDir, `${job.id}.zip`);
    if (!/^[0-9a-f-]{36}$/.test(job.id)) return null;
    return path.dirname(file) === path.resolve(config.exportDir) && fs.existsSync(file) ? file : null;
  }

  kick() {
    if (this.current || this._kicking || this._shuttingDown) return;
    clearTimeout(this._wakeTimer);
    this._kicking = true;
    setImmediate(async () => {
      try {
        if (this.session?.reader?.blocked) return; // B6: nothing reads while Discord refuses the account
        const { rows } = await q(
          `SELECT id FROM export_job WHERE status = 'queued'
              AND (progress->>'retryAt' IS NULL OR (progress->>'retryAt')::timestamptz <= now())
            ORDER BY created_at LIMIT 1`
        );
        if (rows[0]) {
          this._runPromise = this._run(rows[0].id);
          await this._runPromise;
        }
      } catch (error) {
        xlog.error("runner failed", { error });
      } finally {
        this._kicking = false;
      }
      if (!this.current && !this._shuttingDown && !this.session?.reader?.blocked) {
        const { rows } = await q(
          `SELECT (progress->>'retryAt')::timestamptz AS retry_at FROM export_job WHERE status = 'queued'
            ORDER BY retry_at NULLS FIRST LIMIT 1`
        ).catch(() => ({ rows: [] }));
        if (!rows.length || this._shuttingDown || this._kicking) return;
        const wait = Number(rows[0].retry_at) - Date.now();
        if (wait > 0) this._wakeTimer = setTimeout(() => this.kick(), Math.min(wait + 50, 2_147_483_647)).unref();
        else this.kick();
      }
    });
  }

  async _run(id) {
    const controller = new AbortController();
    this.current = { id, controller };
    const job = await this.get(id);
    const progress = this._progress(job);
    try {
      await q("UPDATE export_job SET status = 'running', started_at = COALESCE(started_at, now()), updated_at = now() WHERE id = $1", [id]);
      const account = await getAccount();
      if (!account.discord_user_id) throw Object.assign(new Error("account_not_connected"), { code: "account_not_connected" });
      const reader = this.session.reader;
      const ctx = { reader, history: this.history, signal: controller.signal, progress, accountId: account.discord_user_id };
      const startAt = Math.max(0, PHASES.indexOf(job.phase || "snapshot"));
      await pruneVoiceCursors(job, progress);
      for (const phase of PHASES.slice(startAt)) {
        if (phase === "threads" && job.options.scope === "latest") continue;
        if (controller.signal.aborted) throw new ExportAborted();
        // B6: nothing continues (not even the build of a ZIP that would be called "done") while Discord refuses the account.
        const blocked = blockError(reader);
        if (blocked) throw blocked;
        if (phase !== "build" && this.session.state !== "connected") {
          await this._waitConnected(controller.signal);
        }
        if (phase === "messages" && job.options.scope !== "latest" && !job.options.historyUntil) {
          job.options.historyUntil = new Date().toISOString();
          await q("UPDATE export_job SET phase = $2, options = $3, updated_at = now() WHERE id = $1", [id, phase, JSON.stringify(job.options)]);
        } else {
          await q("UPDATE export_job SET phase = $2, updated_at = now() WHERE id = $1", [id, phase]);
        }
        progress.set({ phase });
        await progress.flush();
        progress.set({ retryAt: null });
        if (phase === "snapshot") await snapshotPhase(job, ctx);
        else if (phase === "threads") await threadsPhase(job, ctx);
        else if (phase === "messages") {
          try {
            await messagesPhase(job, ctx);
          } finally {
            await this.history.close().catch((error) => xlog.warn("could not close export tab", { error }));
          }
        }
        else if (phase === "media") await mediaPhase(job, ctx);
        if (phase !== "build") progress.set({ autoRetries: 0, pausedFor: null }); // a phase finished: progress was made
        else if (phase === "build") {
          const built = await buildArchive({ ...job, started_at: job.started_at }, ctx);
          await q(
            `UPDATE export_job SET status = 'done', phase = 'done', zip_name = $2, zip_bytes = $3, zip_sha256 = $4,
               finished_at = now(), updated_at = now() WHERE id = $1`,
            [id, built.zipName, built.bytes, built.sha256]
          );
          progress.set({ phase: "done", counts: built.counts });
        }
      }
      await progress.flush();
      xlog.info("export done", { id });
    } catch (error) {
      if (this._shuttingDown) {
        // B2: the app is stopping; the job stays "running" and resumeOnBoot re-queues it from its checkpoints.
        xlog.info("export interrupted by the app shutdown; it continues on the next start", { id });
        await progress.flush().catch(() => {});
        return;
      }
      const cancelled = error instanceof ExportAborted || error?.code === "cancelled" || controller.signal.aborted;
      const code = cancelled ? "cancelled" : error?.code || "export_failed";
      if (!cancelled && (code === "read_budget" || code === "browser_rate_limited")) {
        const resumeAt = Date.parse(error?.detail || "") || Date.now() + 60 * 60_000;
        const retryAt = new Date(resumeAt + (code === "read_budget" ? 5000 : 0)).toISOString();
        xlog.info("export paused before its next Discord read", { id, code, retryAt });
        progress.set({ retryAt, pausedFor: code, lastTransient: code });
        await progress.flush();
        await q("UPDATE export_job SET status = 'queued', updated_at = now() WHERE id = $1", [id]);
        return;
      }
      const retries = Number(progress.get("autoRetries") || 0);
      if (!cancelled && TRANSIENT.has(code) && retries < 3) {
        // A Discord blip (reconnect, rate limit, page reload): wait, then continue from the checkpoints. The wait is
        // stored on the job (retryAt) so kick() does not pick it up early (review #7).
        const retryAt = new Date(Date.now() + 60_000).toISOString();
        xlog.warn("export paused on a transient error; retrying in 60 s", { id, code, retries });
        progress.set({ autoRetries: retries + 1, lastTransient: code, retryAt });
        await progress.flush();
        await q("UPDATE export_job SET status = 'queued', updated_at = now() WHERE id = $1", [id]);
        return;
      }
      if (!cancelled) xlog.error("export failed", { id, error });
      const flagged = ACCOUNT_FLAG_CODES.includes(code);
      const recent = flagged ? this.session?.reader?.blocked?.recentChannels || [] : [];
      if (recent.length) {
        // The run of refusals before the flag looked like "no access" one channel at a time: read them again on resume.
        await q(
          `UPDATE export_cursor SET state = CASE WHEN state = 'no_access' THEN 'pending' ELSE state END, threads_listed = false
            WHERE job_id = $1 AND channel_id = ANY($2::bigint[])`,
          [id, recent]
        ).catch((e) => xlog.warn("could not reopen the refused channels", { error: e }));
      }
      await q(
        "UPDATE export_job SET status = $2, error = $3, finished_at = now(), updated_at = now() WHERE id = $1",
        [id, cancelled ? "cancelled" : "failed", cancelled ? null : String(code).slice(0, 200)]
      );
      progress.set({
        phase: cancelled ? "cancelled" : "failed",
        error: cancelled ? null : code,
        ...(flagged ? { flag: { kind: error?.detail || null, status: error?.status ?? null, discordCode: error?.discordCode ?? null } } : {}),
      });
      await progress.flush();
    } finally {
      progress.stop();
      this.current = null;
    }
  }

  async _waitConnected(signal) {
    const deadline = Date.now() + 10 * 60_000;
    while (this.session.state !== "connected") {
      if (signal.aborted) throw new ExportAborted();
      if (["login_required", "wrong_account", "stopped", "error"].includes(this.session.state) || Date.now() > deadline) {
        throw Object.assign(new Error("discord_not_connected"), { code: "discord_not_connected" });
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  /** Throttled progress: DB every 2 s, websocket every 1 s. */
  _progress(job) {
    const state = { ...(job.progress || {}), startedAt: job.started_at || new Date().toISOString() };
    let dirty = false;
    let lastPush = 0;
    const push = () => {
      const now = Date.now();
      if (now - lastPush < 1000) return;
      lastPush = now;
      this.hub.broadcast("export.progress", { id: job.id, status: "running", progress: { ...state, reader: { ...this.session.reader.stats } } });
    };
    const flush = async () => {
      if (!dirty) return;
      dirty = false;
      state.updatedAt = new Date().toISOString();
      await q("UPDATE export_job SET progress = $2, updated_at = now() WHERE id = $1", [job.id, JSON.stringify(state)]).catch(() => {});
      const fresh = await this.get(job.id).catch(() => null);
      if (fresh) this.hub.broadcast("export.progress", { id: job.id, status: fresh.status, progress: fresh.progress, zipName: fresh.zip_name, zipBytes: fresh.zip_bytes, error: fresh.error });
    };
    const timer = setInterval(() => flush().catch(() => {}), 2000);
    timer.unref();
    return {
      get: (key) => state[key],
      set(patch) {
        Object.assign(state, patch);
        dirty = true;
        push();
      },
      add(patch) {
        for (const [k, v] of Object.entries(patch)) state[k] = (Number(state[k]) || 0) + v;
        dirty = true;
        push();
      },
      flush,
      stop() {
        clearInterval(timer);
      },
    };
  }
}
