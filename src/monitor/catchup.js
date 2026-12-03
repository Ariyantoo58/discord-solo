// R1 (0.3.0): the catch-up after a disconnect, for everything Solo stores. Replaces the 0.2.0 gap backfill (DMs +
// watched channels only, oldest-first from the newest stored message, at most 5 pages of 100 per channel: what was
// beyond that was lost, and a live message stored before the backfill ran hid the gap for good).
//
// A gap = messages Discord has in a channel that Solo did not see: (after_id, until_id]. Gaps are RECORDED inside the
// ingest's dispatch chain (on READY / READY_SUPPLEMENTAL / a passive update), i.e. before any later live message is
// stored, so a live message can never hide one; they live in the DB (a restart continues them). They are READ
// newest-first like the official client scrolling up (before=, 50 per page), a few pages of one channel per turn so a
// huge channel never starves the others (DMs first, then watched channels, then the rest), every read paced by the
// reader and counted against the shared Discord read caps (the monitor's share, see config.reader). A gap stays
// pending until it is read to its end: there is no per-channel limit and nothing is dropped.
//
// Which channels: DMs / group DMs (not closed), watched channels and their threads, and (store-all) every other server
// channel / thread the account can read (by its roles; "unknown" only when Solo has already stored messages there),
// big servers only while "Monitor large servers too" is on. Floor: nothing older than the account's first connect
// (and, for unwatched server channels, than the moment store-all started) is caught up.
//
// Review 2026-11-27:
// - A channel Solo first hears of AFTER the session's READY (a thread created while away and found by a live reply, a
//   forum scan, a thread sync, a server that was unavailable at READY) is measured from what Solo had BEFORE the
//   session (messages received before the READY): a live reply stored a moment earlier no longer hides its history
//   (a forum post's first message = its lead). Channels measured at READY ("covered") keep using everything stored.
// - The storage guard gates the reads: "stop" = no catch-up at all, "pause" = DMs and watched channels only. A gap is
//   never marked read when its messages could not be stored; it stays pending until storage allows it.
// - Reads for unwatched server channels stop at lowSharePercent of the monitor's share (DMs + watched keep room).
import config from "../config.js";
import { q } from "../db/pool.js";
import { readForumStarterInBrowser } from "../engine/browser-history.js";
import { canReadHistory } from "../engine/permissions.js";
import { ACCOUNT_FLAG_CODES, ReaderError } from "../engine/reader.js";
import log from "../log.js";
import { getAccount, markChannelSeenUpTo, needsForumStarter, snowflakeFromTime, upsertChannels } from "../store/discord-store.js";
import { getSetting } from "../store/settings.js";
import { channelInfo, isWatchedSync, noteThreadParent } from "./watch.js";

const clog = log.child("[catchup]");
export const STORE_ALL_SINCE_SETTING = "store_all_since";
const MESSAGE_TYPES = new Set([0, 2, 5, 10, 11, 12, 13]);
const FORUM_TYPES = new Set([15, 16]);
const NO_ACCESS_CODES = new Set([50001, 50013, 10003]);
const TRANSIENT = new Set(["no_page", "no_token", "transport_failed", "server_error", "rate_limited", "aborted"]);
// not the gap's own fault: the worker stops and the gap is retried later, never charged (a 401 = the Discord session
// expired; the owner logs in again)
const STOPS = new Set(["read_budget", "unauthorized", ...ACCOUNT_FLAG_CODES]);
const MAX_ERROR_TURNS = 3;
const PRUNE_EVERY_MS = 3600_000;
const COVERED_MAX = 200_000;
const FORUM_SCAN_MS = 30_000;
const FORUM_API_FALLBACK = new Set(["history_timeout", "history_no_progress", "history_invalid_response", "history_transport"]);

const big = (v) => BigInt(v);
const maxId = (...ids) => ids.filter(Boolean).reduce((a, b) => (a === null || big(b) > big(a) ? String(b) : a), null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Catchup {
  /**
   * @param {object} deps
   * @param {object} deps.session          the DiscordSession (its reader + connection state)
   * @param {() => boolean} [deps.bigServersInScope]  "Monitor large servers too"
   */
  constructor({
    session,
    hub = null,
    storage = null,
    storeAll = config.discord.storeAllMessages,
    bigServersInScope = () => true,
    largeThreshold = config.discord.largeGuildMemberThreshold,
    timings = config.catchup,
    readForumStarter = readForumStarterInBrowser,
  }) {
    this.session = session;
    this.hub = hub;
    this.storage = storage;
    this.ingest = null;
    this.storeAll = storeAll;
    this.bigServersInScope = bigServersInScope;
    this.largeThreshold = largeThreshold;
    this.readForumStarter = readForumStarter;
    this.t = { forumScanMs: FORUM_SCAN_MS, ...config.catchup, ...timings };
    this._running = null;
    this._timer = null;
    this._stopped = false;
    this._forumScans = new Set(); // watched forum / media channel ids to list once (new posts while away)
    this._forumScanDue = false;
    this._lastScheduledForumId = "0";
    this._sessionStart = null; // when this session's READY was applied (messages received before it = "before")
    this._covered = new Set(); // channel ids measured since that READY (their stored messages have no hole)
    this._prunedAt = 0;
    this.stats = { reads: 0, stored: 0, gapsDone: 0, lastAt: null, lastError: null, pausedUntil: null, waitingFor: null };
    // the guard leaving "stop" / "pause": read what waited
    this.storage?.on?.("change", () => this.kick());
  }

  setIngest(ingest) {
    this.ingest = ingest;
  }

  /** A fresh session (called by the ingest at the start of READY, inside the dispatch chain). */
  beginSession(at = new Date()) {
    this._sessionStart = at;
    this._covered.clear();
  }

  /** Channels whose whole history in this session arrives live (created live: a new thread, channel, server). */
  noteCovered(ids) {
    if (this._covered.size > COVERED_MAX) this._covered.clear();
    for (const id of ids || []) if (id) this._covered.add(String(id));
  }

  /**
   * The highest catch-up priority the worker may read now: 0 = nothing (storage "stop"), 2 = DMs + watched channels
   * (storage "pause", or the unwatched share of the monitor's reads is used up), 3 = everything.
   */
  maxPriority() {
    const state = this.storage?.state || "ok";
    if (state === "stop") return 0;
    if (state !== "ok") return 2;
    return this.lowShareLeft() ? 3 : 2;
  }

  /** Is there room left for reads of unwatched server channels (lowSharePercent of the monitor's hour / day)? */
  lowShareLeft() {
    const usage = this.session?.reader?.budgetUsage?.()?.monitor;
    if (!usage) return true;
    const share = Math.max(0, Math.min(100, this.t.lowSharePercent ?? 60)) / 100;
    return usage.hour < Math.floor(usage.perHour * share) && usage.day < Math.floor(usage.perDay * share);
  }

  async _floors() {
    const account = await getAccount();
    if (!account.first_connected_at) return null;
    const first = snowflakeFromTime(account.first_connected_at);
    const since = await getSetting(STORE_ALL_SINCE_SETTING).catch(() => null);
    const storeAllFloor = since?.at ? maxId(first, snowflakeFromTime(since.at)) : first;
    return { first, storeAllFloor };
  }

  /**
   * Record the gaps of these channels. Returns how many gaps were opened or extended.
   * - reason "ready": inside the ingest chain at READY / READY_SUPPLEMENTAL (nothing of the new session is stored yet);
   *   these channels are "covered" from then on.
   * - any other reason (a passive update, a thread / server found later, a forum scan, a resolved thread): a channel
   *   not covered is measured from the messages received BEFORE this session (a live message stored since then must
   *   not hide what came while Solo was away).
   * - until: the gap reaches at least this id (a live message just received: "subscribed"); openEnded: a channel
   *   whose newest message id is unknown is read from its newest message down.
   * - reason "forum_starter": look up only the opening message of a newly created forum post.
   */
  async recordGaps(channelIds, { reason = "ready", until = null, openEnded = false } = {}) {
    const ids = [...new Set((channelIds || []).map(String).filter((v) => /^\d{1,19}$/.test(v)))];
    if (!ids.length) return 0;
    const floors = await this._floors();
    if (!floors) return 0;
    const inChainReady = reason === "ready";
    const forumStarter = reason === "forum_starter";
    const before = !inChainReady && this._sessionStart ? this._sessionStart.toISOString() : null;
    const { rows } = await q(
      `SELECT c.id::text, c.kind, c.type, c.guild_id::text, c.parent_id::text, c.last_message_id::text,
              c.seen_last_message_id::text, c.closed_at, c.permission_overwrites, p.permission_overwrites AS parent_overwrites,
              g.roles, g.member_roles, g.owner_id::text AS owner_id, g.member_count,
              (SELECT max(m.id) FROM message m WHERE m.channel_id = c.id)::text AS newest,
              CASE WHEN $2::timestamptz IS NULL THEN NULL
                   ELSE (SELECT max(m.id) FROM message m WHERE m.channel_id = c.id AND m.received_at < $2::timestamptz)::text END AS newest_before
         FROM channel c LEFT JOIN channel p ON p.id = c.parent_id LEFT JOIN guild g ON g.id = c.guild_id
        WHERE c.id = ANY($1::bigint[]) AND c.deleted_at IS NULL`,
      [ids, before]
    );
    const accountId = await this.ingest?.accountId?.().catch(() => null);
    const gaps = [];
    const measured = [];
    for (const row of rows) {
      const isPrivate = row.kind === "dm" || row.kind === "group_dm";
      // no DB lookup per channel here: this runs inside the dispatch chain at READY, for every channel of the account
      const info = { watched: isWatchedSync(row.id, { kind: row.kind, parent_id: row.parent_id }) };
      if (!isPrivate && FORUM_TYPES.has(row.type)) {
        if (info.watched) this._forumScans.add(row.id);
        continue;
      }
      const untilId = forumStarter ? row.id : maxId(row.last_message_id, until);
      if ((!untilId && !openEnded) || (!isPrivate && !MESSAGE_TYPES.has(row.type))) continue;
      let priority;
      let floor = floors.first;
      if (isPrivate) {
        if (row.closed_at) continue;
        priority = 1;
      } else if (info.watched) {
        priority = 2;
      } else {
        if (!this.storeAll) continue;
        if ((row.member_count ?? 0) > this.largeThreshold && !this.bigServersInScope()) continue;
        const access = canReadHistory({
          guild: { id: row.guild_id, roles: row.roles, owner_id: row.owner_id },
          channel: { permission_overwrites: row.kind === "thread" ? row.parent_overwrites : row.permission_overwrites },
          memberRoleIds: row.member_roles,
          userId: accountId,
        });
        // A newly announced forum thread is in view even if the local role cache is incomplete.
        if (access === "no" || (access === "unknown" && !row.newest && !forumStarter)) continue;
        priority = 3;
        floor = floors.storeAllFloor;
      }
      // covered = measured at this session's READY (or created live since): what is stored has no hole, the newest
      // stored message is the bound. Otherwise only what Solo had before this session counts.
      const covered = inChainReady || !before || this._covered.has(row.id);
      const after = forumStarter
        ? maxId((big(row.id) - 1n).toString(), floor)
        : maxId(covered ? row.newest : row.newest_before, row.seen_last_message_id, floor);
      measured.push(row.id);
      if (!after || (untilId && big(untilId) <= big(after))) continue;
      gaps.push({ channelId: row.id, guildId: row.guild_id, after, until: untilId, priority, reason });
    }
    this.noteCovered(inChainReady ? ids : measured);
    const recorded = await this._upsertGaps(gaps);
    if (recorded || this._forumScans.size) this.kick();
    return recorded;
  }

  /** Open or extend gaps, one statement (a READY after a long absence can name thousands of channels). */
  async _upsertGaps(gaps) {
    if (!gaps.length) return 0;
    const { rowCount } = await q(
      `INSERT INTO catchup_gap (channel_id, guild_id, after_id, until_id, priority, reason)
       SELECT r."channelId"::bigint, r."guildId"::bigint, r.after::bigint, r.until::bigint, r.priority, r.reason
         FROM json_to_recordset($1::json) AS r("channelId" text, "guildId" text, after text, until text, priority int, reason text)
       ON CONFLICT (channel_id, after_id) WHERE state = 'pending' DO UPDATE SET
         until_id = CASE WHEN catchup_gap.until_id IS NULL OR EXCLUDED.until_id IS NULL OR catchup_gap.cursor_id IS NOT NULL
                         THEN catchup_gap.until_id ELSE GREATEST(catchup_gap.until_id, EXCLUDED.until_id) END,
         priority = LEAST(catchup_gap.priority, EXCLUDED.priority)`,
      [JSON.stringify(gaps)]
    );
    return rowCount;
  }

  /** A passive update (Discord: this session is not subscribed to that server): the announced channels' gaps. */
  async recordPassive({ channels }) {
    if (!channels?.length) return 0;
    for (const c of channels) {
      await q("UPDATE channel SET last_message_id = GREATEST(last_message_id, $2::bigint), updated_at = now() WHERE id = $1", [c.channelId, c.lastMessageId]);
    }
    return this.recordGaps(
      channels.map((c) => c.channelId),
      { reason: "passive" }
    );
  }

  start() {
    this._stopped = false;
    this._scheduleForumScan();
    this._timer = setInterval(() => this.kick(), this.t.idleMs);
    this._timer.unref?.();
  }

  stop() {
    this._stopped = true;
    this._forumStarterAbort?.abort();
    clearInterval(this._timer);
    clearTimeout(this._forumScanTimer);
    clearTimeout(this._resumeTimer);
  }

  /** Read pending gaps now (one worker; a second kick while it runs is absorbed). */
  kick() {
    if (this._running || this._stopped || !this.ingest) return this._running;
    this._running = this._loop()
      .catch((error) => {
        this.stats.lastError = error?.code || error?.message || "error";
        clog.warn("catch-up stopped", { error: this.stats.lastError });
      })
      .finally(() => {
        this._running = null;
      });
    return this._running;
  }

  _ready() {
    const reader = this.session?.reader;
    if (!reader || reader.blocked) return "reader_blocked";
    if (this.session.state !== "connected") return "not_connected";
    // S12: never a read before the client's own headers (X-Super-Properties) were seen on its own requests
    if (!this.session.tap?.clientHeaders?.["x-super-properties"]) return "client_headers";
    return null;
  }

  async _loop() {
    for (;;) {
      if (this._stopped) return;
      const waiting = this._ready();
      this.stats.waitingFor = waiting;
      if (waiting) return;
      if (this.stats.pausedUntil && Date.now() < this.stats.pausedUntil) return;
      const maxPriority = this.maxPriority();
      if (!maxPriority) {
        this.stats.waitingFor = "storage"; // nothing could be stored: the guard's change kicks the worker again
        return;
      }
      // watched forums only (priority 2): allowed while storage pauses unwatched channels
      let forumId = this._forumScans.values().next().value;
      if (!forumId && this._forumScanDue) {
        this._scheduleForumScan();
        forumId = await this._nextWatchedForum();
      }
      if (forumId) {
        this._forumScans.delete(forumId);
        const scanned = await this._guard(() => this._scanForum(forumId));
        this._scheduleForumScan();
        if (scanned === "stop") {
          this._forumScans.add(forumId); // not lost: scanned when the worker goes again
          return;
        }
        continue;
      }
      const { rows } = await q(
        `SELECT id, channel_id::text, guild_id::text, after_id::text, until_id::text, cursor_id::text, priority, pages, fetched, reason,
                COALESCE(error, '') AS error
           FROM catchup_gap WHERE state = 'pending' AND priority <= $1
           ORDER BY (reason = 'forum_starter') DESC, priority, updated_at, id LIMIT 1`,
        [maxPriority]
      );
      if (!rows[0]) {
        this.stats.waitingFor = maxPriority < 3 ? (this.storage?.state && this.storage.state !== "ok" ? "storage" : "low_share") : null;
        await this._prune();
        return;
      }
      // "gated" (the storage guard / the unwatched share changed during the turn): pick again with the new limit
      const done = await this._guard(() => this._turn(rows[0]), rows[0]);
      if (done === "stop") return;
    }
  }

  _scheduleForumScan() {
    clearTimeout(this._forumScanTimer);
    this._forumScanDue = false;
    if (this._stopped) return;
    this._forumScanTimer = setTimeout(() => {
      this._forumScanDue = true;
      this.kick();
    }, this.t.forumScanMs);
    this._forumScanTimer.unref?.();
  }

  /** Scan one watched forum per interval, rotating even when a forum has no new activity. */
  async _nextWatchedForum() {
    const { rows } = await q(
      `SELECT c.id::text FROM watch w
         JOIN channel c ON c.id = w.channel_id
         JOIN guild g ON g.id = c.guild_id
        WHERE c.kind = 'guild' AND c.type = ANY($2::int[]) AND c.deleted_at IS NULL AND g.present
        ORDER BY (c.id <= $1::bigint), c.id LIMIT 1`,
      [this._lastScheduledForumId, [...FORUM_TYPES]]
    );
    const id = rows[0]?.id;
    if (id) this._lastScheduledForumId = id;
    return id;
  }

  /** Read gaps are kept a week (the Account numbers), then dropped. */
  async _prune() {
    if (Date.now() - this._prunedAt < PRUNE_EVERY_MS) return;
    this._prunedAt = Date.now();
    await q("DELETE FROM catchup_gap WHERE state <> 'pending' AND updated_at < now() - interval '7 days'").catch(() => {});
  }

  /**
   * Run one read task; a budget / transient / account / session stop pauses the worker (returns "stop"). Anything else
   * is this gap's own problem: it is marked "error" after a few turns instead of being retried for ever.
   */
  async _guard(fn, gap = null) {
    try {
      const result = await fn();
      return result === "stop" || result === "gated" ? result : "ok";
    } catch (error) {
      const code = error?.code || "error";
      this.stats.lastError = code;
      if (gap && !STOPS.has(code) && !TRANSIENT.has(code)) {
        const turns = (Number(gap.error.match(/^turns=(\d+)/)?.[1]) || 0) + 1;
        await q("UPDATE catchup_gap SET error = $2, state = $3, updated_at = now() WHERE id = $1", [
          gap.id,
          `turns=${turns} ${String(code).slice(0, 80)}`,
          turns >= MAX_ERROR_TURNS ? "error" : "pending",
        ]).catch(() => {});
        clog.warn("catch-up turn failed", { channel: gap.channel_id, code });
        return "ok";
      }
      if (code === "read_budget") {
        const at = Date.parse(error?.detail || "") || Date.now() + 10 * 60_000;
        this.stats.pausedUntil = at;
        clearTimeout(this._resumeTimer);
        this._resumeTimer = setTimeout(() => {
          this.stats.pausedUntil = null;
          this.kick();
        }, Math.max(1000, at - Date.now() + 1000));
        this._resumeTimer.unref?.();
        return "stop";
      }
      if (TRANSIENT.has(code)) {
        await sleep(Math.min(this.t.idleMs, 5000));
        return "stop";
      }
      // an account flag (the reader blocked every read) or anything else: stop; the owner's unblock / the timer kicks
      return "stop";
    }
  }

  async _turn(gap) {
    if (gap.reason === "forum_starter") return this._turnForumStarter(gap);
    const reader = this.session.reader;
    const pageSize = this.t.pageSize;
    const until = gap.until_id;
    let cursor = gap.cursor_id || (until ? (big(until) + 1n).toString() : null);
    let pages = gap.pages;
    let fetched = gap.fetched;
    let finished = null;
    let newest = null;
    let stopped = false;
    for (let i = 0; i < this.t.pagesPerTurn; i += 1) {
      // the storage guard may have changed since this gap was picked: a page that could not be stored is not read
      if (gap.priority > this.maxPriority()) {
        stopped = true;
        break;
      }
      const res = await reader.get(`/channels/${gap.channel_id}/messages`, { limit: pageSize, ...(cursor ? { before: cursor } : {}) }, { budget: "monitor" });
      this._noteRead();
      if (res.status === 403 || res.status === 404 || NO_ACCESS_CODES.has(res.discordCode)) {
        finished = "no_access";
        break;
      }
      if (res.status !== 200 || !Array.isArray(res.data)) {
        const turns = (Number(gap.error.match(/^turns=(\d+)/)?.[1]) || 0) + 1;
        await q("UPDATE catchup_gap SET error = $2, state = $3, updated_at = now() WHERE id = $1", [
          gap.id,
          `turns=${turns} http_${res.status}`,
          turns >= MAX_ERROR_TURNS ? "error" : "pending",
        ]);
        return;
      }
      const batch = [...res.data].sort((a, b) => (big(b.id) > big(a.id) ? 1 : big(b.id) < big(a.id) ? -1 : 0));
      const fresh = batch.filter((m) => big(m.id) > big(gap.after_id) && (!until || big(m.id) <= big(until)));
      if (fresh.length) {
        const result = await this.ingest.ingestBackfill([...fresh].reverse(), { guildId: gap.guild_id });
        this.stats.stored += result.stored;
        if (result.skipped) {
          // the guard turned while this page was stored: keep the cursor before this page (it is read again later).
          // If the guard did not turn, the channel is no longer watched (the owner unticked it): it waits as an
          // unwatched one from now on (otherwise the same page would be read again and again).
          if (gap.priority <= this.maxPriority()) await q("UPDATE catchup_gap SET priority = 3 WHERE id = $1", [gap.id]);
          stopped = true;
          break;
        }
        await this._discoverThreads(fresh, gap);
      }
      if (!newest && batch[0]) newest = String(batch[0].id);
      pages += 1;
      fetched += fresh.length;
      if (batch.length < pageSize || fresh.length < batch.length) {
        finished = "done";
        break;
      }
      cursor = String(batch[batch.length - 1].id);
    }
    if (stopped) {
      // progress so far is kept; a gap not started stays "not started" (a later READY may still extend it)
      if (pages > gap.pages) {
        await q("UPDATE catchup_gap SET cursor_id = $2, pages = $3, fetched = $4, updated_at = now() WHERE id = $1", [gap.id, cursor, pages, fetched]);
      }
      return "gated";
    }
    if (finished) {
      return this._finishGap(gap, { state: finished, pages, fetched, cursor, seenUntil: until || newest });
    }
    // more to read: the next turn of this gap comes after the other channels' turns (round robin by updated_at)
    await q("UPDATE catchup_gap SET cursor_id = $2, pages = $3, fetched = $4, updated_at = now() WHERE id = $1", [gap.id, cursor, pages, fetched]);
  }

  async _turnForumStarter(gap) {
    const threadId = gap.channel_id;
    if (!(await needsForumStarter(threadId))) return this._finishGap(gap);
    if (this._stopped) return "stop";
    if (gap.priority > this.maxPriority()) return "gated";
    const { browser, reader } = this.session;
    const controller = new AbortController();
    const { signal } = controller;
    this._forumStarterAbort = controller;
    const started = Date.now();
    try {
      const result = await this.readForumStarter({
        browser, reader, guildId: gap.guild_id, threadId, signal, onRead: () => this._noteRead(),
      }).catch((error) => {
        if (error.code === "browser_rate_limited") throw new ReaderError("rate_limited", error);
        if (error.code === "history_server_error") throw new ReaderError("server_error", error);
        if (!FORUM_API_FALLBACK.has(error.code)) throw error;
        return { status: "missing", pages: 0 };
      });
      let pages = gap.pages + result.pages;
      if (result.status === "no_access") return this._finishGap(gap, { state: "no_access", pages });
      let message = result.message;
      let method = "browser";
      if (!message) {
        // The Gateway may have filled this gap during navigation or scrolling.
        if (!(await needsForumStarter(threadId))) return this._finishGap(gap, { pages });
        if (signal.aborted || this._ready()) return "stop";
        if (gap.priority > this.maxPriority()) return "gated";
        method = "api";
        const res = await reader.get(`/channels/${threadId}/messages`, { limit: 1, before: (big(threadId) + 1n).toString() }, { budget: "monitor", signal, retry: false });
        this._noteRead();
        if (res.status === 403 || res.status === 404 || NO_ACCESS_CODES.has(res.discordCode)) {
          return this._finishGap(gap, { state: "no_access", pages });
        }
        if (res.status !== 200 || !Array.isArray(res.data)) throw new ReaderError("history_invalid_response");
        pages += 1;
        message = res.data.find((candidate) => candidate?.id === threadId && candidate.channel_id === threadId);
        if (!message) throw new ReaderError("history_no_progress");
      }
      if (signal.aborted) return "stop";
      const { stored, skipped } = await this.ingest.ingestForumStarter(message, { guildId: gap.guild_id });
      this.stats.stored += stored;
      if (skipped) {
        if (gap.priority <= this.maxPriority()) await q("UPDATE catchup_gap SET priority = 3 WHERE id = $1", [gap.id]);
        return "gated";
      }
      if (stored) clog.info("forum starter recovered", { threadId, method, pages, elapsedMs: Date.now() - started });
      return this._finishGap(gap, { pages, fetched: gap.fetched + 1 });
    } finally {
      this._forumStarterAbort = null;
    }
  }

  _noteRead() {
    this.stats.reads += 1;
    this.stats.lastAt = new Date().toISOString();
  }

  async _finishGap(gap, { state = "done", pages = gap.pages, fetched = gap.fetched, cursor = gap.cursor_id, seenUntil = null } = {}) {
    await q("UPDATE catchup_gap SET state = $2, pages = $3, fetched = $4, cursor_id = $5, updated_at = now() WHERE id = $1", [
      gap.id, state, pages, fetched, cursor,
    ]);
    if (seenUntil) await markChannelSeenUpTo(gap.channel_id, seenUntil);
    this.stats.gapsDone += 1;
    this.hub?.broadcast("catchup.progress", await this.status().catch(() => null));
  }

  /** A thread started in a caught-up channel (its message carries the thread, or a "thread created" system line). */
  async _discoverThreads(messages, gap) {
    for (const m of messages) {
      if (m.thread?.id) {
        const thread = { ...m.thread, parent_id: m.thread.parent_id ?? gap.channel_id, guild_id: m.thread.guild_id ?? gap.guild_id };
        noteThreadParent(thread.id, thread.parent_id);
        await upsertChannels([thread], { guildId: gap.guild_id });
        await this.recordGaps([String(thread.id)], { reason: "thread" });
      } else if (Number(m.type) === 18 && m.message_reference?.channel_id) {
        const threadId = String(m.message_reference.channel_id);
        if (!/^\d{1,19}$/.test(threadId)) continue;
        if (!(await channelInfo(threadId))) {
          await upsertChannels([{ id: threadId, type: 11, parent_id: gap.channel_id, guild_id: gap.guild_id, name: typeof m.content === "string" ? m.content : null }], {
            guildId: gap.guild_id,
          });
          noteThreadParent(threadId, gap.channel_id);
        }
        // the thread from what Solo had before this session (a live reply stored since then does not hide its start),
        // newest-first from its newest message (its last message id is not known here)
        await this.recordGaps([threadId], { reason: "thread", openEnded: true });
      }
    }
  }

  /** A watched forum / media channel: latest activity, including replies to existing posts. */
  async _scanForum(forumId) {
    if (!isWatchedSync(forumId)) return;
    const info = await channelInfo(forumId);
    const res = await this.session.reader.get(
      `/channels/${forumId}/threads/search`,
      { archived: "false", sort_by: "last_message_time", sort_order: "desc", limit: 25, offset: 0 },
      { budget: "monitor" }
    );
    this.stats.reads += 1;
    if (res.status !== 200 || !Array.isArray(res.data?.threads)) return;
    const threads = res.data.threads.map((t) => ({ ...t, parent_id: t.parent_id ?? forumId }));
    for (const t of threads) noteThreadParent(t.id, t.parent_id);
    await upsertChannels(threads, { guildId: info?.guild_id || null });
    await this.recordGaps(
      threads.map((t) => String(t.id)),
      { reason: "forum" }
    );
  }

  async status() {
    const { rows } = await q(
      `SELECT count(*) FILTER (WHERE state = 'pending')::int AS pending,
              count(*) FILTER (WHERE state = 'pending' AND cursor_id IS NOT NULL)::int AS in_progress,
              count(*) FILTER (WHERE state = 'done' AND updated_at > now() - interval '24 hours')::int AS done_24h,
              COALESCE(sum(fetched) FILTER (WHERE updated_at > now() - interval '24 hours'), 0)::int AS fetched_24h
         FROM catchup_gap`
    );
    return { ...rows[0], ...this.stats, running: Boolean(this._running) };
  }
}
