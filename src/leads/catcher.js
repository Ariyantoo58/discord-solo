// The mini-jala: every new post in a watched channel (live, a forum post's first message, or gap-backfilled) becomes
// a `lead` row, judged by THE lead filter (contract v2, judged one at a time). The post's input is built exactly like
// jala's catcher (vendored buildOpportunityInput + renderFilterUserMessage), so the same post gets the same message.
// B4 (2026-11-24): the AI is the SHARED office gateway (jala's own key and quota), so the catcher can never flood it:
//   - only channels the owner ticked "leads" for (watch.leads, off by default), and only posts newer than that tick;
//   - a hard cap on real AI calls per rolling hour and per rolling 24 h (LEADS_AI_MAX_PER_HOUR / _PER_DAY, counted
//     in ai_call, failed calls too); when it is reached, nothing is called and the queue shows "menunggu kuota";
//   - after a gateway error (5xx, timeout, 429, refused key, unreachable) every call pauses, 1 min doubling to 30 min
//     (one probe call when the pause ends), and the lead goes back to the queue WITHOUT burning one of its tries;
//   - the gateway's /health is asked only while a lead is due.
// R3 (0.3.0): DMs and group DMs can be ticked for leads too (their link is https://discord.com/channels/@me/<c>/<m>),
// and the owner's own AI filters (ai-filters.js) judge posts of the channels / DMs they are assigned to. Leads and
// custom filters share ONE queue worker, ONE budget (every real call is an ai_call row) and ONE gateway-error pause.
import config from "../config.js";
import { q } from "../db/pool.js";
import log from "../log.js";
import { snowflakeTime } from "../store/discord-store.js";
import { aiAvailable, aiReachable } from "./ai-client.js";
import { filterRev, getFilter, judgeCustom } from "./ai-filters.js";
import { getLeadFilter } from "./filter-store.js";
import { judgePost, modelGateBlocks } from "./judge.js";
import { discordMessageUrl, renderFilterUserMessage } from "./lead-filter-message.js";
import { leadFilterCatchColumns } from "./lead-filter-verdict.js";
import { buildOpportunityInput, isContentMessageType, postFromGateway } from "./opportunity-input.js";

/** A message link: a server message, or (R3) a DM / group DM message. */
export function messageUrl(guildId, channelId, messageId) {
  if (guildId) return discordMessageUrl(guildId, channelId, messageId);
  const ids = [channelId, messageId].map((v) => String(v ?? ""));
  return ids.every((v) => /^\d+$/.test(v)) ? `https://discord.com/channels/@me/${ids[0]}/${ids[1]}` : null;
}

const isPrivateInfo = (info) => info?.kind === "dm" || info?.kind === "group_dm";
/** The filter message's "server" header for a DM / group DM (no server). */
const privateServerName = (info) => (info?.kind === "group_dm" ? "Group DM" : "Direct Message");

const clog = log.child("[leads]");
const RETRY_DELAYS_MIN = [1, 5, 15];
const RETRIABLE = new Set(["timeout", "rate_limited", "http_5xx", "transport", "empty_reply", "parse_error", "schema_violation", "model_unavailable", "model_mismatch"]);
const REUSE_WINDOW_H = 24;
// Errors of the gateway itself (not of the post): they pause every call (the breaker) and never burn a lead's tries.
export const GATEWAY_ERRORS = new Set(["timeout", "http_5xx", "transport", "rate_limited", "auth", "model_unavailable", "model_mismatch", "cancelled"]);
// Of those, the ones a single post could cause (a post that always times out / 5xx): after this many on one lead it
// is given up ("Gagal") so it cannot keep the breaker shut for every other post.
const POST_SUSPECT_ERRORS = new Set(["timeout", "http_5xx"]);
const MAX_GATEWAY_ERRORS_PER_LEAD = 5;
const LEADS_SINCE_GRACE_MS = 60_000;

const LEAD_COLUMNS = `id, message_id::text, channel_id::text, guild_id::text, author_id::text, source, posted_at, url,
  server_name, channel_name, thread_title, author_is_bot, body, state, verdict, tier, reason, rev_share, non_dev,
  low_confidence, rate, engine, work_summary, nsfw, filter_version, model, reused_from, error_code, error_detail,
  attempts, next_attempt_at, status, status_at, judged_at, created_at,
  (SELECT COALESCE(u.global_name, u.username) FROM discord_user u WHERE u.id = lead.author_id) AS author_name`;

const HIT_COLUMNS = `h.id, h.filter_id::text, f.name AS filter_name, h.message_id::text, h.channel_id::text, h.guild_id::text,
  h.author_id::text, h.author_name, h.source, h.posted_at, h.url, h.server_name, h.channel_name, h.thread_title, h.body,
  h.state, h.matched, h.reason, h.model, h.reused_from, h.error_code, h.error_detail, h.attempts, h.next_attempt_at,
  h.status, h.status_at, h.judged_at, h.created_at`;

export async function getFilterHit(id) {
  const { rows } = await q(`SELECT ${HIT_COLUMNS} FROM filter_hit h JOIN ai_filter f ON f.id = h.filter_id WHERE h.id = $1`, [id]);
  return rows[0] || null;
}

/** Custom-filter results. view: matched (default) | unmatched | pending | failed; status: new | handled | ignored. */
export async function listFilterHits({ view = "matched", filterId = null, status = null, limit = 50, beforeId = null } = {}) {
  const where = [];
  const params = [];
  if (view === "matched") where.push("h.state = 'judged' AND h.matched");
  else if (view === "unmatched") where.push("h.state = 'judged' AND NOT h.matched");
  else if (view === "pending") where.push("h.state IN ('queued', 'judging')");
  else if (view === "failed") where.push("h.state = 'failed'");
  if (filterId && /^\d{1,18}$/.test(String(filterId))) {
    params.push(String(filterId));
    where.push(`h.filter_id = $${params.length}`);
  }
  if (status && ["new", "handled", "ignored"].includes(status)) {
    params.push(status);
    where.push(`h.status = $${params.length}`);
  }
  if (beforeId && /^\d{1,18}$/.test(String(beforeId))) {
    params.push(String(beforeId));
    where.push(`h.id < $${params.length}`);
  }
  params.push(Math.min(200, Math.max(1, Number(limit) || 50)));
  const { rows } = await q(
    `SELECT ${HIT_COLUMNS} FROM filter_hit h JOIN ai_filter f ON f.id = h.filter_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY h.id DESC LIMIT $${params.length}`,
    params
  );
  const countParams = filterId && /^\d{1,18}$/.test(String(filterId)) ? [String(filterId)] : [];
  const { rows: counts } = await q(
    `SELECT count(*) FILTER (WHERE state = 'judged' AND matched)::int AS matched,
            count(*) FILTER (WHERE state = 'judged' AND matched AND status = 'new')::int AS matched_new,
            count(*) FILTER (WHERE state = 'judged' AND NOT matched)::int AS unmatched,
            count(*) FILTER (WHERE state IN ('queued', 'judging'))::int AS pending,
            count(*) FILTER (WHERE state = 'failed')::int AS failed
       FROM filter_hit ${countParams.length ? "WHERE filter_id = $1" : ""}`,
    countParams
  );
  return { items: rows, counts: counts[0] };
}

export async function getLead(id) {
  const { rows } = await q(`SELECT ${LEAD_COLUMNS} FROM lead WHERE id = $1`, [id]);
  return rows[0] || null;
}

export async function listLeads({ view = "approved", limit = 50, beforeId = null, status = null } = {}) {
  const where = [];
  const params = [];
  // Filter 2.4.x: Tier 4 = EMBER (approved but kept apart: non-dev volunteer / scout / staff / other-language teams,
  // reason starts with [EMBER:...]). It has its own view so it never mixes with the Tier 1-3 leads.
  if (view === "approved") where.push("state = 'judged' AND verdict = 'approved' AND (tier IS NULL OR tier <> 4)");
  else if (view === "ember") where.push("state = 'judged' AND verdict = 'approved' AND tier = 4");
  else if (view === "rejected") where.push("state = 'judged' AND verdict = 'rejected'");
  else if (view === "pending") where.push("state IN ('queued', 'judging')");
  else if (view === "failed") where.push("state = 'failed'");
  if (status && ["new", "contacted", "ignored"].includes(status)) {
    params.push(status);
    where.push(`status = $${params.length}`);
  }
  if (beforeId && /^\d{1,18}$/.test(String(beforeId))) {
    params.push(String(beforeId));
    where.push(`id < $${params.length}`);
  }
  params.push(Math.min(200, Math.max(1, Number(limit) || 50)));
  const { rows } = await q(
    `SELECT ${LEAD_COLUMNS} FROM lead ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT $${params.length}`,
    params
  );
  const { rows: counts } = await q(
    `SELECT count(*) FILTER (WHERE state = 'judged' AND verdict = 'approved' AND (tier IS NULL OR tier <> 4))::int AS approved,
            count(*) FILTER (WHERE state = 'judged' AND verdict = 'approved' AND (tier IS NULL OR tier <> 4) AND status = 'new')::int AS approved_new,
            count(*) FILTER (WHERE state = 'judged' AND verdict = 'approved' AND tier = 4)::int AS ember,
            count(*) FILTER (WHERE state = 'judged' AND verdict = 'rejected')::int AS rejected,
            count(*) FILTER (WHERE state IN ('queued', 'judging'))::int AS pending,
            count(*) FILTER (WHERE state = 'failed')::int AS failed
       FROM lead`
  );
  return { items: rows, counts: counts[0] };
}

export class Catcher {
  constructor({ hub, ingest, caps = {}, backoff = {}, judgeTimeoutMs = config.leads.judgeTimeoutMs } = {}) {
    this.hub = hub;
    this.ingest = ingest;
    this.busy = false;
    this.timer = null;
    this.stopped = false;
    this.lastProblem = null;
    this.caps = {
      perHour: caps.perHour ?? config.leads.maxCallsPerHour,
      perDay: caps.perDay ?? config.leads.maxCallsPerDay,
    };
    this.backoff = { baseMs: backoff.baseMs ?? config.leads.backoffBaseMs, maxMs: backoff.maxMs ?? config.leads.backoffMaxMs };
    this.judgeTimeoutMs = judgeTimeoutMs;
    this.breaker = null; // { until, failures, code, at } while AI calls are paused after gateway errors
    this.quotaState = null; // the last budget check that found the cap reached
  }

  start() {
    this.ingest.on("message", (event) => this.onMessage(event).catch((error) => clog.error("catch failed", { error })));
    this.timer = setInterval(() => this.process().catch((error) => clog.error("process failed", { error })), 5000);
    this.timer.unref();
    // Leads / custom-filter rows stuck "judging" by a crash go back to the queue.
    q("UPDATE lead SET state = 'queued' WHERE state = 'judging'").catch(() => {});
    q("UPDATE filter_hit SET state = 'queued' WHERE state = 'judging'").catch(() => {});
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  /** Real AI calls in the rolling hour / 24 h against the caps; capped + when it frees up again. */
  async usage() {
    const { rows } = await q(
      `SELECT count(*) FILTER (WHERE at > now() - interval '1 hour')::int AS hour, count(*)::int AS day
         FROM ai_call WHERE at > now() - interval '24 hours'`
    );
    const used = rows[0];
    const { perHour, perDay } = this.caps;
    const hourFull = used.hour >= perHour;
    const dayFull = used.day >= perDay;
    let resumesAt = null;
    // The cap frees up when enough of the oldest calls in the window have aged out.
    const freeAt = async (interval, count, cap) => {
      if (cap <= 0) return null; // AI switched off by config: never
      const { rows: r } = await q(
        `SELECT at + interval '${interval}' AS free_at FROM ai_call WHERE at > now() - interval '${interval}' ORDER BY at OFFSET $1 LIMIT 1`,
        [Math.max(0, count - cap)]
      );
      return r[0]?.free_at ? new Date(r[0].free_at).toISOString() : null;
    };
    if (dayFull) resumesAt = await freeAt("24 hours", used.day, perDay);
    if (hourFull) {
      const h = await freeAt("1 hour", used.hour, perHour);
      if (h && (!resumesAt || h > resumesAt)) resumesAt = h;
    }
    return {
      hour: { used: used.hour, cap: perHour },
      day: { used: used.day, cap: perDay },
      capped: hourFull || dayFull,
      cappedBy: dayFull ? "day" : hourFull ? "hour" : null,
      resumesAt,
    };
  }

  /** For /api/status and the Leads page. queued / failed = leads + custom-filter rows (one queue, one budget). */
  async status() {
    const quota = await this.usage().catch(() => null);
    const { rows } = await q(
      `SELECT (SELECT count(*) FROM lead WHERE state = 'queued')::int AS leads_queued,
              (SELECT count(*) FROM lead WHERE state = 'failed')::int AS leads_failed,
              (SELECT count(*) FROM filter_hit WHERE state = 'queued')::int AS hits_queued,
              (SELECT count(*) FROM filter_hit WHERE state = 'failed')::int AS hits_failed`
    );
    const r = rows[0];
    return {
      quota,
      breaker: this.breaker && Date.now() < this.breaker.until ? { ...this.breaker, until: new Date(this.breaker.until).toISOString() } : null,
      queued: r.leads_queued + r.hits_queued,
      failed: r.leads_failed + r.hits_failed,
      filterHits: { queued: r.hits_queued, failed: r.hits_failed },
      lastProblem: this.lastProblem,
    };
  }

  /** A stored message from the ingest -> maybe a lead, maybe custom-filter rows. */
  async onMessage(event) {
    await this._leadFrom(event);
    await this._filterHitsFrom(event).catch((error) => clog.error("filter queue failed", { error }));
  }

  async _leadFrom({ message: m, info, decision, source, thread, selfId }) {
    if (!decision?.watched || decision.leads !== true) return;
    if (selfId && String(m.author?.id) === String(selfId)) return; // our own posts are never leads
    if (!isContentMessageType(m.type)) return;
    // B4: only posts made after leads were turned on for this channel (a backfill of older history is never judged).
    if (decision.leadsSince) {
      const postedAt = Date.parse(snowflakeTime(String(m.id)) || m.timestamp || "");
      if (Number.isFinite(postedAt) && postedAt < Date.parse(decision.leadsSince) - LEADS_SINCE_GRACE_MS) return;
    }
    const isThread = info?.kind === "thread";
    // Inside a thread only the starter is a post (a forum post's first message has the thread's id).
    const isStarter = isThread && (Boolean(thread) || String(m.id) === String(m.channel_id));
    if (isThread && !isStarter) return;
    const input = buildOpportunityInput(
      postFromGateway(m, { threadTitle: isStarter ? (thread?.name ?? info?.name) : null, isThreadStarter: isStarter })
    );
    if (input.isEmpty) return;
    const guildId = m.guild_id ? String(m.guild_id) : info?.guild_id || null;
    const isPrivate = !guildId && isPrivateInfo(info);
    const row = {
      message_id: String(m.id),
      channel_id: String(m.channel_id),
      guild_id: guildId,
      author_id: m.author?.id ? String(m.author.id) : null,
      source: source === "backfill" ? "gap_backfill" : isStarter ? "thread" : "live",
      posted_at: m.timestamp || null,
      url: messageUrl(guildId, m.channel_id, m.id),
      server_name: isPrivate ? privateServerName(info) : info?.guild_name || null,
      channel_name: isPrivate ? (info?.kind === "group_dm" ? info?.name || null : null) : isThread ? info?.parent_name || null : info?.name || null,
      thread_title: input.threadTitle,
      author_is_bot: input.authorIsBot,
      body: input.body,
      content_sha1: input.contentSha1,
    };
    const { rows } = await q(
      `INSERT INTO lead (message_id, channel_id, guild_id, author_id, source, posted_at, url, server_name, channel_name,
                         thread_title, author_is_bot, body, content_sha1)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (message_id) DO NOTHING RETURNING id`,
      [row.message_id, row.channel_id, row.guild_id, row.author_id, row.source, row.posted_at, row.url, row.server_name,
        row.channel_name, row.thread_title, row.author_is_bot, row.body, row.content_sha1]
    );
    if (!rows[0]) return;
    this.hub?.broadcast("lead.new", await getLead(rows[0].id));
    setImmediate(() => this.process().catch(() => {}));
  }

  /** R3: one filter_hit row per enabled custom filter assigned to the message's channel / DM (or its parent). */
  async _filterHitsFrom({ message: m, info, decision, source, thread, selfId }) {
    const assigned = Array.isArray(decision?.filters) ? decision.filters : [];
    if (!decision?.watched || !assigned.length) return;
    if (selfId && String(m.author?.id) === String(selfId)) return; // the owner's own messages are never judged
    if (!isContentMessageType(m.type)) return;
    const { rows: enabled } = await q("SELECT id::text FROM ai_filter WHERE enabled AND id = ANY($1::bigint[])", [assigned.map((f) => f.filterId)]);
    const on = new Set(enabled.map((r) => r.id));
    const postedAt = Date.parse(snowflakeTime(String(m.id)) || m.timestamp || "");
    const isThread = info?.kind === "thread";
    const isStarter = isThread && (Boolean(thread) || String(m.id) === String(m.channel_id));
    const input = buildOpportunityInput(
      postFromGateway(m, { threadTitle: isStarter ? (thread?.name ?? info?.name) : null, isThreadStarter: isStarter })
    );
    if (input.isEmpty) return;
    const guildId = m.guild_id ? String(m.guild_id) : info?.guild_id || null;
    const isPrivate = !guildId && isPrivateInfo(info);
    let created = 0;
    for (const f of assigned) {
      if (!on.has(f.filterId)) continue;
      // only posts made after the filter was assigned (a catch-up of older history is never judged)
      if (f.since && Number.isFinite(postedAt) && postedAt < Date.parse(f.since) - LEADS_SINCE_GRACE_MS) continue;
      const { rows } = await q(
        `INSERT INTO filter_hit (filter_id, message_id, channel_id, guild_id, author_id, author_name, source, posted_at, url,
                                 server_name, channel_name, thread_title, author_is_bot, body, content_sha1)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (filter_id, message_id) DO NOTHING RETURNING id`,
        [
          f.filterId,
          String(m.id),
          String(m.channel_id),
          guildId,
          m.author?.id ? String(m.author.id) : null,
          m.author?.global_name || m.author?.username || null,
          source === "backfill" ? "gap_backfill" : isStarter ? "thread" : "live",
          m.timestamp || null,
          messageUrl(guildId, m.channel_id, m.id),
          isPrivate ? privateServerName(info) : info?.guild_name || null,
          isPrivate ? (info?.kind === "group_dm" ? info?.name || null : null) : isThread ? info?.parent_name || null : info?.name || null,
          isThread ? info?.name || thread?.name || null : null,
          input.authorIsBot,
          input.body || input.threadTitle || "",
          input.contentSha1,
        ]
      );
      if (rows[0]) {
        created += 1;
        this.hub?.broadcast("filterhit.new", await getFilterHit(rows[0].id));
      }
    }
    if (created) setImmediate(() => this.process().catch(() => {}));
  }

  async retry(id) {
    const { rowCount } = await q(
      "UPDATE lead SET state = 'queued', attempts = 0, gateway_errors = 0, next_attempt_at = NULL, error_code = NULL, error_detail = NULL WHERE id = $1 AND state IN ('failed', 'judged')",
      [id]
    );
    if (rowCount) setImmediate(() => this.process().catch(() => {}));
    return rowCount > 0;
  }

  async retryFilterHit(id) {
    const { rowCount } = await q(
      `UPDATE filter_hit SET state = 'queued', attempts = 0, gateway_errors = 0, next_attempt_at = NULL, error_code = NULL,
         error_detail = NULL, reused_from = NULL WHERE id = $1 AND state IN ('failed', 'judged')`,
      [id]
    );
    if (rowCount) setImmediate(() => this.process().catch(() => {}));
    return rowCount > 0;
  }

  async setFilterHitStatus(id, status) {
    if (!["new", "handled", "ignored"].includes(status)) throw Object.assign(new Error("invalid_status"), { status: 400, code: "invalid_status" });
    const { rowCount } = await q("UPDATE filter_hit SET status = $2, status_at = now() WHERE id = $1", [id, status]);
    if (rowCount) this.hub?.broadcast("filterhit.updated", await getFilterHit(id));
    return rowCount > 0;
  }

  async setStatus(id, status) {
    if (!["new", "contacted", "ignored"].includes(status)) throw Object.assign(new Error("invalid_status"), { status: 400, code: "invalid_status" });
    const { rowCount } = await q("UPDATE lead SET status = $2, status_at = now() WHERE id = $1", [id, status]);
    if (rowCount) this.hub?.broadcast("lead.updated", await getLead(id));
    return rowCount > 0;
  }

  /** Mark the queued leads / filter rows with why they wait (only rows whose reason changes: no churn every tick). */
  async _markWaiting(code, detail) {
    for (const table of ["lead", "filter_hit"]) {
      await q(
        `UPDATE ${table} SET error_code = $1, error_detail = $2 WHERE state = 'queued' AND (error_code IS DISTINCT FROM $1 OR error_detail IS DISTINCT FROM $2)`,
        [code, detail]
      );
    }
  }

  /**
   * The next due item of the ONE queue: the older of the next lead and the next custom-filter row (by when it became
   * due), claimed (state judging). { kind: "lead" | "hit", row } or null.
   */
  async _claimNext() {
    const due = (table) =>
      q(
        `SELECT id, COALESCE(next_attempt_at, created_at) AS due FROM ${table}
          WHERE state = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= now())
          ORDER BY next_attempt_at NULLS FIRST, id LIMIT 1`
      ).then((r) => r.rows[0] || null);
    const [lead, hit] = await Promise.all([due("lead"), due("filter_hit")]);
    if (!lead && !hit) return null;
    const pickLead = lead && (!hit || new Date(lead.due) <= new Date(hit.due));
    if (pickLead) {
      const { rows } = await q(`UPDATE lead SET state = 'judging' WHERE id = $1 AND state = 'queued' RETURNING ${LEAD_COLUMNS}, content_sha1, gateway_errors`, [lead.id]);
      return rows[0] ? { kind: "lead", row: rows[0] } : null;
    }
    const { rows } = await q("UPDATE filter_hit SET state = 'judging' WHERE id = $1 AND state = 'queued' RETURNING *", [hit.id]);
    return rows[0] ? { kind: "hit", row: rows[0] } : null;
  }

  /** Judge due leads and custom-filter rows one at a time, within the budget and never while the breaker is open. */
  async process() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      // Nothing due: no AI and no /health ping at all.
      const { rows: due } = await q(
        `SELECT (SELECT count(*) FROM lead WHERE state = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= now()))::int
              + (SELECT count(*) FROM filter_hit WHERE state = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= now()))::int AS n`
      );
      if (!due[0].n) return;
      // Nothing to judge with: leave the queue alone (no re-claim churn every tick, review #17).
      if (!(await aiAvailable())) {
        for (const table of ["lead", "filter_hit"]) {
          await q(`UPDATE ${table} SET error_code = 'ai_not_configured', error_detail = 'AI belum tersambung' WHERE state = 'queued' AND error_code IS NULL`);
        }
        this.lastProblem = { code: "ai_not_configured", at: new Date().toISOString() };
        return;
      }
      // B4: paused after gateway errors.
      if (this.breaker && Date.now() < this.breaker.until) {
        await this._markWaiting("ai_paused", `AI dijeda sampai ${new Date(this.breaker.until).toISOString()} (${this.breaker.code})`);
        return;
      }
      // Configured but unreachable (the SSH tunnel to the office gateway is down): wait, burn no attempts.
      if (!(await aiReachable())) {
        await this._markWaiting("ai_unreachable", "AI tidak terjangkau");
        this.lastProblem = { code: "ai_unreachable", at: new Date().toISOString() };
        return;
      }
      for (let i = 0; i < 20 && !this.stopped; i += 1) {
        // B4: the budget is checked before EVERY call.
        const quota = await this.usage();
        if (quota.capped) {
          this.quotaState = quota;
          await this._markWaiting("ai_quota", `Kuota AI habis (${quota.cappedBy === "day" ? `${quota.day.used}/${quota.day.cap} per 24 jam` : `${quota.hour.used}/${quota.hour.cap} per jam`})`);
          this.lastProblem = { code: "ai_quota", at: new Date().toISOString() };
          return;
        }
        this.quotaState = null;
        const next = await this._claimNext();
        if (!next) return;
        if (next.kind === "lead") await this._judge(next.row);
        else await this._judgeFilterHit(next.row);
        if (this.breaker && Date.now() < this.breaker.until) return; // a gateway error: stop, no storm
      }
    } finally {
      this.busy = false;
    }
  }

  _openBreaker(code) {
    const failures = (this.breaker?.failures || 0) + 1;
    const { baseMs, maxMs } = this.backoff;
    // A refused key will not fix itself in a minute: wait the longest right away.
    const pauseMs = code === "auth" ? maxMs : Math.min(maxMs, baseMs * 2 ** Math.min(failures - 1, 20));
    this.breaker = { until: Date.now() + pauseMs, failures, code, at: new Date().toISOString() };
    clog.warn("AI gateway error: every lead call paused", { code, pauseMs, failures });
    return this.breaker;
  }

  async _judge(lead) {
    // Same post content judged recently: reuse that verdict (spam reposts cost nothing).
    if (lead.content_sha1) {
      const { rows: prior } = await q(
        `SELECT id, verdict, tier, reason, rev_share, non_dev, low_confidence, rate, engine, work_summary, nsfw, filter_version, model
           FROM lead WHERE content_sha1 = $1 AND id <> $2 AND state = 'judged' AND reused_from IS NULL
            AND judged_at > now() - make_interval(hours => $3) ORDER BY judged_at DESC LIMIT 1`,
        [lead.content_sha1, lead.id, REUSE_WINDOW_H]
      );
      if (prior[0]) {
        const p = prior[0];
        await q(
          `UPDATE lead SET state = 'judged', verdict = $2, tier = $3, reason = $4, rev_share = $5, non_dev = $6,
             low_confidence = $7, rate = $8, engine = $9, work_summary = $10, nsfw = $11, filter_version = $12, model = $13,
             reused_from = $14, judged_at = now(), error_code = NULL, error_detail = NULL WHERE id = $1`,
          [lead.id, p.verdict, p.tier, p.reason, p.rev_share, p.non_dev, p.low_confidence, p.rate, p.engine, p.work_summary, p.nsfw, p.filter_version, p.model, p.id]
        );
        this.hub?.broadcast("lead.updated", await getLead(lead.id));
        return;
      }
    }
    const filter = await getLeadFilter();
    if (!filter.ok) return this._wait(lead, filter.error, filter.detail, 10);
    if (!(await aiAvailable())) return this._wait(lead, "ai_not_configured", "AI belum tersambung", 5);

    const userMessage = renderFilterUserMessage({
      source: "discord",
      server: lead.server_name,
      channel: lead.channel_name,
      thread_title: lead.thread_title,
      posted_at: lead.posted_at ? new Date(lead.posted_at).toISOString() : null,
      judged_at: new Date().toISOString(),
      author_is_bot: lead.author_is_bot,
      url: lead.url,
      input: "text",
      body: lead.body,
    });
    // The model gate (a pinned model answered by another one) pauses without any HTTP call: not an AI call, no breaker.
    if (modelGateBlocks(filter.filter)) return this._wait(lead, "model_unavailable", "model yang diminta filter sedang tidak tersedia", 10);
    const healthyBefore = !this.breaker; // the gateway was fine before this call (no pause, no failed probe)
    const startedAt = Date.now();
    const { rows: call } = await q("INSERT INTO ai_call (lead_id) VALUES ($1) RETURNING id", [lead.id]);
    const result = await judgePost({ filter: filter.filter, userMessage, timeoutMs: this.judgeTimeoutMs });
    await q("UPDATE ai_call SET outcome = $2, duration_ms = $3 WHERE id = $1", [call[0].id, result.ok ? "ok" : result.errorCode || "error", Date.now() - startedAt]).catch(() => {});
    if (result.ok) {
      this.breaker = null;
      const cols = leadFilterCatchColumns(result.verdict);
      const tier = Number.isInteger(result.verdict.tier) ? result.verdict.tier : null;
      await q(
        `UPDATE lead SET state = 'judged', verdict = $2, tier = $3, reason = $4, rev_share = $5, non_dev = $6,
           low_confidence = $7, rate = $8, engine = $9, work_summary = $10, nsfw = $11, filter_version = $12, model = $13,
           attempts = attempts + 1, judged_at = now(), error_code = NULL, error_detail = NULL WHERE id = $1`,
        [lead.id, result.verdict.verdict, tier, cols.aiReasoning, cols.isRevShare, result.verdict.non_dev === true,
          result.verdict.low_confidence === true, cols.rate, cols.engine, cols.workSummary, cols.isNsfw,
          filter.filter.version, result.model]
      );
      this.lastProblem = null;
      this.hub?.broadcast("lead.updated", await getLead(lead.id));
      return;
    }
    this.lastProblem = { code: result.errorCode, at: new Date().toISOString() };
    if (GATEWAY_ERRORS.has(result.errorCode)) {
      // B4: the gateway's problem, not the post's: pause every call, keep the lead's tries.
      const breaker = this._openBreaker(result.errorCode);
      // Counted against the post only when the gateway was otherwise fine (it answered the call before): during a
      // gateway outage the probe posts never pile up errors (review 2026-11-24).
      const gatewayErrors = (lead.gateway_errors || 0) + (POST_SUSPECT_ERRORS.has(result.errorCode) && healthyBefore ? 1 : 0);
      if (gatewayErrors >= MAX_GATEWAY_ERRORS_PER_LEAD) {
        await q(
          "UPDATE lead SET state = 'failed', gateway_errors = $2, error_code = $3, error_detail = $4, next_attempt_at = NULL WHERE id = $1",
          [lead.id, gatewayErrors, result.errorCode, `gagal ${gatewayErrors}x di gateway: ${String(result.detail || "").slice(0, 250)}`]
        );
      } else {
        // Back in the queue after the pause; a lead that just failed goes behind the others (a different post probes next).
        await q(
          `UPDATE lead SET state = 'queued', gateway_errors = $2, error_code = $3, error_detail = $4,
             next_attempt_at = to_timestamp($5 / 1000.0) + make_interval(secs => $6) WHERE id = $1`,
          [lead.id, gatewayErrors, result.errorCode, String(result.detail || "").slice(0, 300), breaker.until, 30 * gatewayErrors]
        );
      }
      this.hub?.broadcast("lead.updated", await getLead(lead.id));
      return;
    }
    const attempts = lead.attempts + 1;
    const retriable = RETRIABLE.has(result.errorCode) && attempts <= RETRY_DELAYS_MIN.length;
    clog.warn("lead filter failed", { lead: lead.id, code: result.errorCode, attempts });
    await q(
      `UPDATE lead SET state = $2, attempts = $3, error_code = $4, error_detail = $5,
         next_attempt_at = CASE WHEN $2 = 'queued' THEN now() + make_interval(mins => $6) ELSE NULL END WHERE id = $1`,
      [lead.id, retriable ? "queued" : "failed", attempts, result.errorCode, String(result.detail || "").slice(0, 300), RETRY_DELAYS_MIN[Math.min(attempts, RETRY_DELAYS_MIN.length) - 1]]
    );
    this.hub?.broadcast("lead.updated", await getLead(lead.id));
  }

  /** R3: one custom-filter row: the same budget, pause and retry rules as a lead; the message is already stored. */
  async _judgeFilterHit(hit) {
    const filter = await getFilter(hit.filter_id);
    if (!filter?.enabled) {
      await q("UPDATE filter_hit SET state = 'failed', error_code = 'filter_disabled', error_detail = 'filter dimatikan / dihapus', next_attempt_at = NULL WHERE id = $1", [hit.id]);
      this.hub?.broadcast("filterhit.updated", await getFilterHit(hit.id));
      return;
    }
    const rev = filterRev(filter);
    // the same post content under the same filter text, judged recently: the same answer (reposts cost nothing)
    if (hit.content_sha1) {
      const { rows: prior } = await q(
        `SELECT id, matched, reason, model FROM filter_hit
          WHERE filter_id = $1 AND content_sha1 = $2 AND filter_rev = $3 AND id <> $4 AND state = 'judged' AND reused_from IS NULL
            AND judged_at > now() - make_interval(hours => $5) ORDER BY judged_at DESC LIMIT 1`,
        [hit.filter_id, hit.content_sha1, rev, hit.id, REUSE_WINDOW_H]
      );
      if (prior[0]) {
        await q(
          `UPDATE filter_hit SET state = 'judged', matched = $2, reason = $3, model = $4, filter_rev = $5, reused_from = $6, judged_at = now(),
             error_code = NULL, error_detail = NULL WHERE id = $1`,
          [hit.id, prior[0].matched, prior[0].reason, prior[0].model, rev, prior[0].id]
        );
        this.hub?.broadcast("filterhit.updated", await getFilterHit(hit.id));
        return;
      }
    }
    if (!(await aiAvailable())) return this._waitHit(hit, "ai_not_configured", "AI belum tersambung", 5);
    const leadFilter = await getLeadFilter();
    const userMessage = renderFilterUserMessage({
      source: "discord",
      server: hit.server_name,
      channel: hit.channel_name,
      thread_title: hit.thread_title,
      posted_at: hit.posted_at ? new Date(hit.posted_at).toISOString() : null,
      judged_at: new Date().toISOString(),
      author_is_bot: hit.author_is_bot,
      url: hit.url,
      input: "text",
      body: hit.body,
    });
    const healthyBefore = !this.breaker;
    const startedAt = Date.now();
    const { rows: call } = await q("INSERT INTO ai_call (filter_hit_id) VALUES ($1) RETURNING id", [hit.id]);
    const result = await judgeCustom({
      filter,
      userMessage,
      effort: leadFilter.ok ? leadFilter.filter.effort || "medium" : "medium",
      timeoutMs: this.judgeTimeoutMs,
    });
    await q("UPDATE ai_call SET outcome = $2, duration_ms = $3 WHERE id = $1", [call[0].id, result.ok ? "ok" : result.errorCode || "error", Date.now() - startedAt]).catch(() => {});
    if (result.ok) {
      this.breaker = null;
      await q(
        `UPDATE filter_hit SET state = 'judged', matched = $2, reason = $3, model = $4, filter_rev = $5, attempts = attempts + 1,
           judged_at = now(), error_code = NULL, error_detail = NULL WHERE id = $1`,
        [hit.id, result.verdict.match, result.verdict.reason, result.model, rev]
      );
      this.lastProblem = null;
      this.hub?.broadcast("filterhit.updated", await getFilterHit(hit.id));
      return;
    }
    this.lastProblem = { code: result.errorCode, at: new Date().toISOString() };
    if (GATEWAY_ERRORS.has(result.errorCode)) {
      const breaker = this._openBreaker(result.errorCode);
      const gatewayErrors = (hit.gateway_errors || 0) + (POST_SUSPECT_ERRORS.has(result.errorCode) && healthyBefore ? 1 : 0);
      if (gatewayErrors >= MAX_GATEWAY_ERRORS_PER_LEAD) {
        await q("UPDATE filter_hit SET state = 'failed', gateway_errors = $2, error_code = $3, error_detail = $4, next_attempt_at = NULL WHERE id = $1", [
          hit.id,
          gatewayErrors,
          result.errorCode,
          `gagal ${gatewayErrors}x di gateway: ${String(result.detail || "").slice(0, 250)}`,
        ]);
      } else {
        await q(
          `UPDATE filter_hit SET state = 'queued', gateway_errors = $2, error_code = $3, error_detail = $4,
             next_attempt_at = to_timestamp($5 / 1000.0) + make_interval(secs => $6) WHERE id = $1`,
          [hit.id, gatewayErrors, result.errorCode, String(result.detail || "").slice(0, 300), breaker.until, 30 * gatewayErrors]
        );
      }
      this.hub?.broadcast("filterhit.updated", await getFilterHit(hit.id));
      return;
    }
    const attempts = hit.attempts + 1;
    const retriable = RETRIABLE.has(result.errorCode) && attempts <= RETRY_DELAYS_MIN.length;
    clog.warn("custom filter failed", { hit: hit.id, code: result.errorCode, attempts });
    await q(
      `UPDATE filter_hit SET state = $2, attempts = $3, error_code = $4, error_detail = $5,
         next_attempt_at = CASE WHEN $2 = 'queued' THEN now() + make_interval(mins => $6) ELSE NULL END WHERE id = $1`,
      [hit.id, retriable ? "queued" : "failed", attempts, result.errorCode, String(result.detail || "").slice(0, 300), RETRY_DELAYS_MIN[Math.min(attempts, RETRY_DELAYS_MIN.length) - 1]]
    );
    this.hub?.broadcast("filterhit.updated", await getFilterHit(hit.id));
  }

  async _waitHit(hit, code, detail, minutes) {
    this.lastProblem = { code, at: new Date().toISOString() };
    await q(`UPDATE filter_hit SET state = 'queued', error_code = $2, error_detail = $3, next_attempt_at = now() + make_interval(mins => $4) WHERE id = $1`, [
      hit.id,
      code,
      String(detail || "").slice(0, 300),
      minutes,
    ]);
    this.hub?.broadcast("filterhit.updated", await getFilterHit(hit.id));
  }

  async _wait(lead, code, detail, minutes) {
    this.lastProblem = { code, at: new Date().toISOString() };
    await q(
      `UPDATE lead SET state = 'queued', error_code = $2, error_detail = $3, next_attempt_at = now() + make_interval(mins => $4) WHERE id = $1`,
      [lead.id, code, String(detail || "").slice(0, 300), minutes]
    );
    this.hub?.broadcast("lead.updated", await getLead(lead.id));
  }
}
