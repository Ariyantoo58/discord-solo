// Export jobs: one at a time, in the background, resumable. A job's state lives in export_job + export_cursor +
// media, so a restart re-queues a running job and it continues from its checkpoints; the build is always redone
// (it is derived from the DB).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import config from "../config.js";
import { q, tx } from "../db/pool.js";
import { ACCOUNT_FLAG_CODES } from "../engine/reader.js";
import log from "../log.js";
import { STORE_ALL_SINCE_SETTING } from "../monitor/catchup.js";
import { getAccount } from "../store/discord-store.js";
import { getSetting } from "../store/settings.js";
import { BrowserExportHistory } from "./browser-history.js";
import { buildArchive } from "./build.js";
import { blockError, ExportAborted, estimateExport, hasPendingThreadDiscovery, mediaPhase, messagesPhase, pruneVoiceCursors, snapshotPhase, threadsPhase } from "./harvest.js";
import { MEDIA_RECOVERY_AVAILABLE, RETRYABLE_MEDIA } from "./media-recovery.js";
import { ACCESSIBLE_EXPORT_CURSOR } from "./scope.js";

const xlog = log.child("[export-runner]");
const PHASES = ["snapshot", "threads", "messages", "media", "build"];
const TIMED_PHASES = new Set(["messages", "media", "build"]);
const TRANSIENT = new Set(["no_page", "no_token", "transport_failed", "server_error", "rate_limited", "discord_not_connected"]);
// B6: an export whose minimal estimate is above this many Discord calls needs the owner's explicit confirm; so does
// any window longer than CONFIRM_ABOVE_DAYS (or with no start: the full history).
export const CONFIRM_ABOVE_CALLS = 1000;
export const CONFIRM_ABOVE_DAYS = 90;

const bad = (code) => Object.assign(new Error(code), { status: 400, code });

async function requireIdleExportQueue(client) {
  await client.query("SELECT pg_advisory_xact_lock(4610018612)");
  const { rowCount } = await client.query("SELECT 1 FROM export_job WHERE status IN ('queued', 'running') LIMIT 1");
  if (rowCount) throw Object.assign(new Error("export_already_running"), { status: 409, code: "export_already_running" });
}

/**
 * The default reads the last 50 messages of each DM. Servers and full history are explicit choices.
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
  if (scope !== "latest") out.historyUntil = new Date(now).toISOString();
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
      pacing: reader?.pacing || config.reader,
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
    const now = Date.now();
    const options = validateOptions(input, { now });
    this._readerBlocked();
    const estimate = await this._estimate(options);
    if (estimate.minCalls > CONFIRM_ABOVE_CALLS && input?.confirm !== true) {
      throw Object.assign(new Error("confirm_required"), { status: 400, code: "confirm_required", estimate });
    }
    options.estimate = estimate;
    const id = crypto.randomUUID();
    await tx(async (client) => {
      await requireIdleExportQueue(client);
      await client.query("INSERT INTO export_job (id, status, phase, options, progress, created_at) VALUES ($1, 'queued', 'snapshot', $2, $3, $4)", [
        id, JSON.stringify(options), JSON.stringify({ phase: "snapshot", messages: 0, channelsDone: 0 }), new Date(now),
      ]);
    });
    this.kick();
    return this.get(id);
  }

  async get(id) {
    const { rows } = await q(
      `SELECT id, status, phase, options, progress, error, zip_name, zip_bytes, zip_sha256, created_at, started_at, finished_at,
              COALESCE(${MEDIA_RECOVERY_AVAILABLE}, false) AS "canRetryMedia"
         FROM export_job j WHERE id = $1`,
      [id]
    );
    return rows[0] || null;
  }

  async list(limit = null) {
    const { rows } = await q(
      `SELECT id, status, phase, options, progress, error, zip_name, zip_bytes, zip_sha256, created_at, started_at, finished_at,
              COALESCE(${MEDIA_RECOVERY_AVAILABLE}, false) AS "canRetryMedia"
         FROM export_job j ORDER BY created_at DESC LIMIT $1`,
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

  /** Continue a failed, cancelled or partially archived job from its checkpoints. */
  async resume(id, mode) {
    if (mode !== undefined && mode !== "media") throw bad("invalid_resume_mode");
    this._readerBlocked();
    const resumed = await tx(async (client) => {
      if (mode === "media") await requireIdleExportQueue(client);
      else await client.query("SELECT pg_advisory_xact_lock(4610018612)");
      const { rows: [job] } = await client.query(
        `SELECT status, phase, zip_name, options, progress, ${MEDIA_RECOVERY_AVAILABLE} AS "canRetryMedia"
           FROM export_job j WHERE id = $1 FOR UPDATE`, [id]
      );
      if (!job || !["failed", "cancelled", "done"].includes(job.status)) return false;
      if (mode === "media" || job.progress.mediaRetry === true) {
        if (mode !== "media") await requireIdleExportQueue(client);
        if (!job.canRetryMedia) return false;
        if (!job.progress.mediaRetry) {
          await client.query(
            `UPDATE export_job_media r SET retry_state = 'queued' FROM media m
              WHERE r.job_id = $1 AND r.url_key = m.url_key AND ${RETRYABLE_MEDIA}`, [id]
          );
        }
        await client.query(
          `UPDATE export_job SET status = 'queued', phase = 'media', error = NULL, finished_at = NULL, updated_at = now(),
             progress = (progress - 'autoRetries' - 'retryAt' - 'pausedFor' - 'mediaRetryResult') ||
                        '{"phase":"media","mediaRetry":true}'::jsonb WHERE id = $1`, [id]
        );
        return true;
      }
      let retryPhase = null;
      if (job.zip_name) {
        const { rows: [missing] } = await client.query(
          `SELECT COALESCE(bool_or(ec.active_threads_state = 'error' OR ec.archived_threads_state = 'error'), false) AS threads,
                  COALESCE(bool_or(ec.state = 'error' OR ec.history_stop = 'stalled'), false) AS messages
             FROM export_cursor ec JOIN channel c ON c.id = ec.channel_id
            WHERE ec.job_id = $1 AND ${ACCESSIBLE_EXPORT_CURSOR}`, [id]
        );
        if (job.options.scope !== "latest" && missing.threads) retryPhase = "threads";
        else if (missing.messages) retryPhase = "messages";
      }
      if (job.status === "done" && !retryPhase) return false;
      await requireIdleExportQueue(client);
      if (retryPhase) {
        await client.query("UPDATE export_cursor SET state = 'pending', history_stop = NULL WHERE job_id = $1 AND history_stop = 'stalled'", [id]);
      }
      await client.query(
        `UPDATE export_job SET status = 'queued', error = NULL, phase = $2, finished_at = NULL, updated_at = now(),
           message_scope_ready = message_scope_ready AND NOT $3,
           progress = (progress - 'autoRetries' - 'retryAt' - 'pausedFor') || jsonb_build_object('phase', $2::text)
                      || CASE WHEN $3 AND zip_name IS NOT NULL THEN '{"archiveScopeChanged":true}'::jsonb ELSE '{}'::jsonb END
         WHERE id = $1`,
        [id, retryPhase ?? job.phase, Boolean(retryPhase)]
      );
      return true;
    });
    if (resumed) this.kick();
    return resumed;
  }

  /** Delete a finished job and its zip. */
  async remove(id) {
    return tx(async (client) => {
      const { rows: [job] } = await client.query("SELECT status FROM export_job WHERE id = $1 FOR UPDATE", [id]);
      if (!job) return false;
      if (["queued", "running"].includes(job.status)) throw Object.assign(new Error("job_active"), { status: 409, code: "job_active" });
      if (fs.existsSync(config.exportDir)) {
        for (const file of fs.readdirSync(config.exportDir)) {
          if (file === `${id}.zip` || (file.startsWith(`${id}.`) && /^[0-9a-f]{64}\.zip$/.test(file.slice(id.length + 1)))) {
            fs.rmSync(path.join(config.exportDir, file), { force: true });
          }
        }
      }
      await client.query("DELETE FROM export_job WHERE id = $1", [id]);
      return true;
    });
  }

  zipPathFor(job) {
    if (!/^[0-9a-f-]{36}$/.test(job.id)) return null;
    if (/^[0-9a-f]{64}$/.test(job.zip_sha256 || "")) {
      const version = path.join(config.exportDir, `${job.id}.${job.zip_sha256}.zip`);
      if (fs.existsSync(version)) return version;
    }
    const legacy = path.join(config.exportDir, `${job.id}.zip`);
    return fs.existsSync(legacy) ? legacy : null;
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
      const { rows: [started] } = await q(
        "UPDATE export_job SET status = 'running', started_at = COALESCE(started_at, now()), updated_at = now() WHERE id = $1 AND status = 'queued' RETURNING started_at", [id]
      );
      if (!started) return;
      job.started_at = started.started_at;
      const account = await getAccount();
      if (!account.discord_user_id) throw Object.assign(new Error("account_not_connected"), { code: "account_not_connected" });
      const reader = this.session.reader;
      const retryMedia = job.progress.mediaRetry === true;
      const ctx = { reader, history: this.history, signal: controller.signal, progress, accountId: account.discord_user_id, retryMedia };
      let startAt = Math.max(0, PHASES.indexOf(job.phase || "snapshot"));
      if (!retryMedia) await pruneVoiceCursors(job, progress);
      if (!retryMedia && job.options.scope !== "latest") {
        const threadsAt = PHASES.indexOf("threads");
        if (startAt <= threadsAt && !job.options.historyUntil) {
          job.options.historyUntil = new Date(job.created_at).toISOString();
          await q("UPDATE export_job SET options = $2 WHERE id = $1", [id, JSON.stringify(job.options)]);
        }
        if (startAt > threadsAt && await hasPendingThreadDiscovery(id)) {
          startAt = threadsAt;
          await q("UPDATE export_job SET phase = 'threads', message_scope_ready = false WHERE id = $1", [id]);
        }
      }
      for (const phase of PHASES.slice(startAt)) {
        if (phase === "threads" && job.options.scope === "latest") continue;
        if (controller.signal.aborted) throw new ExportAborted();
        // B6: nothing continues (not even the build of a ZIP that would be called "done") while Discord refuses the account.
        const blocked = blockError(reader);
        if (blocked) throw blocked;
        if (!retryMedia && phase !== "build" && this.session.state !== "connected") {
          await this._waitConnected(controller.signal);
        }
        await q("UPDATE export_job SET phase = $2, updated_at = now() WHERE id = $1", [id, phase]);
        progress.set({ phase, retryAt: null, pausedFor: null, error: null });
        const startedAt = Date.now();
        if (!retryMedia && TIMED_PHASES.has(phase)) {
          const timings = progress.get("timings") || {};
          progress.set({ timings: { ...timings, [phase]: {
            startedAt: new Date(startedAt).toISOString(), interrupted: Boolean(timings[phase]),
          } }, ...(phase === "media" ? { mediaConcurrency: config.media.concurrency, mediaDownloadBytes: 0, mediaDownloaded: 0 } : {}) });
        }
        await progress.flush();
        let built;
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
        else if (phase === "build") built = await buildArchive(job, ctx);
        if (controller.signal.aborted) throw new ExportAborted();
        if (!retryMedia && TIMED_PHASES.has(phase)) {
          const timings = progress.get("timings");
          const finishedAt = Date.now();
          progress.set({ timings: { ...timings, [phase]: {
            ...timings[phase], finishedAt: new Date(finishedAt).toISOString(), durationMs: finishedAt - startedAt,
          } } });
        }
        if (phase !== "build") progress.set({ autoRetries: 0, pausedFor: null });
        else {
          const previous = this.zipPathFor(job);
          const completed = { phase: "done", mediaRetry: false,
            ...(retryMedia ? { mediaRetryResult: built ? "updated" : "unchanged", timingsReused: true } : {}),
            ...(built ? { counts: built.counts, incompleteChannels: built.counts.partialChannels, archiveScopeChanged: false,
              archiveMediaBytes: built.mediaBytes } : {}) };
          await progress.flush("done", built, completed);
          if (built && previous && previous !== built.zipPath) {
            await fs.promises.rm(previous, { force: true }).catch((error) => xlog.warn("could not remove previous ZIP", { id, error }));
          }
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
        await progress.flush("queued");
        return;
      }
      const retries = Number(progress.get("autoRetries") || 0);
      if (!cancelled && TRANSIENT.has(code) && retries < 3) {
        // A Discord blip (reconnect, rate limit, page reload): wait, then continue from the checkpoints. The wait is
        // stored on the job (retryAt) so kick() does not pick it up early (review #7).
        const retryAt = new Date(Date.now() + 60_000).toISOString();
        xlog.warn("export paused on a transient error; retrying in 60 s", { id, code, retries });
        progress.set({ autoRetries: retries + 1, lastTransient: code, pausedFor: code, retryAt });
        await progress.flush("queued");
        return;
      }
      if (!cancelled) xlog.error("export failed", { id, error });
      const flagged = ACCOUNT_FLAG_CODES.includes(code);
      const recent = flagged && !job.progress.mediaRetry ? this.session?.reader?.blocked?.recentChannels || [] : [];
      if (recent.length) {
        // The run of refusals before the flag looked like "no access" one channel at a time: read them again on resume.
        await q(
          `UPDATE export_cursor SET state = CASE WHEN state = 'no_access' THEN 'pending' ELSE state END,
            active_threads_state = CASE WHEN active_threads_state = 'no_access' THEN 'pending' ELSE active_threads_state END,
            archived_threads_state = CASE WHEN archived_threads_state = 'no_access' THEN 'pending' ELSE archived_threads_state END,
            threads_listed = threads_listed AND active_threads_state <> 'no_access' AND archived_threads_state <> 'no_access'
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
    let flushQueue = Promise.resolve();
    const push = () => {
      const now = Date.now();
      if (now - lastPush < 1000) return;
      lastPush = now;
      this.hub.broadcast("export.progress", { id: job.id, status: "running", progress: { ...state, reader: { ...this.session.reader.stats } } });
    };
    const flush = (status = null, archive = null, completion = null) => {
      const pending = flushQueue.then(async () => {
        if (!dirty && !status) return;
        dirty = false;
        state.updatedAt = new Date().toISOString();
        const update = (query) => query(
          `UPDATE export_job SET progress = $2, status = COALESCE($3, status), updated_at = now(),
             phase = CASE WHEN $3 = 'done' THEN 'done' ELSE phase END,
             zip_name = COALESCE($4, zip_name), zip_bytes = COALESCE($5, zip_bytes), zip_sha256 = COALESCE($6, zip_sha256),
             finished_at = CASE WHEN $3 = 'done' THEN now() ELSE finished_at END
           WHERE id = $1 RETURNING status, progress, zip_name, zip_bytes, error`,
          [job.id, JSON.stringify({ ...state, ...completion }), status, archive?.zipName, archive?.bytes, archive?.sha256]
        );
        const { rows: [fresh] } = await (archive ? tx(async (client) => {
          await client.query("UPDATE export_job_media SET published_in_zip = (url_key = ANY($2::text[])) WHERE job_id = $1",
            [job.id, archive.mediaKeys]);
          return update(client.query.bind(client));
        }) : update(q)).catch((error) => { dirty = true; throw error; });
        if (completion) Object.assign(state, completion);
        if (fresh) this.hub.broadcast("export.progress", { id: job.id, status: fresh.status, progress: fresh.progress, zipName: fresh.zip_name, zipBytes: fresh.zip_bytes, error: fresh.error });
      });
      flushQueue = pending.catch(() => {});
      return pending;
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
