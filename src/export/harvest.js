// Export harvest: Discord -> local DB, resumable. Phases: snapshot (channel list from the live READY state +
// permissions), threads (active + archived), messages (newest to oldest), media (CDN downloads).
import { randomInt } from "node:crypto";
import fs from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import config from "../config.js";
import { q } from "../db/pool.js";
import { canReadHistory } from "../engine/permissions.js";
import { ReaderError } from "../engine/reader.js";
import log from "../log.js";
import { collectMessageMedia, downloadPendingMedia, mediaAbsPath, mediaUrlKey, queueMedia } from "../media/media.js";
import { noteThreadParent } from "../monitor/watch.js";
import { upsertChannels, upsertMessages, upsertUsers } from "../store/discord-store.js";
import { HISTORY_RETRY_CODES, HISTORY_SCROLL_WAIT_MS } from "./browser-history.js";
import { freezeExportMessages, idWindow, prepareExportMedia, SERVER_CHANNEL_MESSAGE_LIMIT, SERVER_MESSAGE_TYPES } from "./scope.js";

const hlog = log.child("[export]");
const THREAD_PARENT_TYPES = [...SERVER_MESSAGE_TYPES, 15, 16];
const VOICE_CHANNEL_TYPES = [2, 13];
const FINAL_CURSOR_STATES = ["done", "no_access", "skipped"];
const NO_ACCESS_CODES = new Set([50001, 50013, 10003]);

const cmpId = (a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);

export class ExportAborted extends Error {
  constructor() {
    super("cancelled");
    this.code = "cancelled";
  }
}

const checkAbort = (signal) => {
  if (signal?.aborted) throw new ExportAborted();
};

/**
 * R2: the DMs of the export = the Direct Messages panel: every open private channel (READY + READY_SUPPLEMENTAL's lazy
 * ones, kept current by CHANNEL_CREATE / DELETE), without message requests and spam requests unless the owner opts in.
 * A DM closed in Discord (CHANNEL_DELETE, or missing from a fresh READY + supplemental) is not in the panel.
 */
export async function dmPanelChannels({ includeRequests = false } = {}) {
  const { rows } = await q(
    `SELECT id::text, kind, last_message_id::text, message_request, spam FROM channel
      WHERE kind IN ('dm', 'group_dm') AND deleted_at IS NULL AND closed_at IS NULL
        AND ($1::boolean OR (NOT message_request AND NOT spam))
      ORDER BY last_message_id DESC NULLS LAST, id`,
    [includeRequests === true]
  );
  return rows;
}

/** What the snapshot would queue for these options: cursors (id + state) and the thread-listing parents. */
async function planCursors(opts, accountId) {
  const { after } = idWindow(opts);
  const guildFilter = Array.isArray(opts.guildIds) ? opts.guildIds : null;
  const cursors = [];
  if (opts.includeDms !== false) {
    for (const r of await dmPanelChannels({ includeRequests: opts.includeRequests === true })) {
      cursors.push({ id: r.id, state: r.last_message_id && cmpId(r.last_message_id, after) > 0 ? "pending" : "done" });
    }
  }
  const { rows: chans } = await q(
    `SELECT c.id::text, c.type, c.guild_id::text, c.last_message_id::text, c.permission_overwrites, c.kind,
            g.id::text AS gid, g.roles, g.member_roles, g.owner_id::text AS owner_id
       FROM channel c JOIN guild g ON g.id = c.guild_id
      WHERE g.present AND c.deleted_at IS NULL AND (c.kind = 'guild' AND c.type = ANY($1::int[]))
        AND ($2::bigint[] IS NULL OR c.guild_id = ANY($2::bigint[]))
      ORDER BY g.name NULLS LAST, g.id, c.position NULLS LAST, c.id`,
    [THREAD_PARENT_TYPES, guildFilter]
  );
  for (const c of chans) {
    const access = canReadHistory({
      guild: { id: c.gid, roles: c.roles, owner_id: c.owner_id },
      channel: { permission_overwrites: c.permission_overwrites },
      memberRoleIds: c.member_roles,
      userId: accountId,
    });
    let state = "pending";
    if (access === "no") state = "no_access";
    else if (!SERVER_MESSAGE_TYPES.includes(c.type)) state = "done"; // forum / media: posts are threads
    else if (!c.last_message_id || cmpId(c.last_message_id, after) <= 0) state = "done"; // nothing in range
    cursors.push({ id: c.id, state });
  }
  // Threads the account already knows (READY / realtime) under the selected channels.
  const parentIds = chans.map((c) => c.id);
  const { rows: threads } = await q(
    `SELECT id::text FROM channel WHERE kind = 'thread' AND deleted_at IS NULL AND parent_id = ANY($1::bigint[]) ORDER BY id`,
    [parentIds]
  );
  for (const t of threads) cursors.push({ id: t.id, state: "pending" });
  const noAccess = new Set(cursors.filter((c) => c.state === "no_access").map((c) => c.id));
  const threadParents = chans.filter((c) => !noAccess.has(c.id)).length;
  const servers = new Set(chans.map((c) => c.gid)).size;
  return { cursors, threadParents, servers };
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const PAGE = 50; // initial estimate for a page loaded by Discord Web
export const FIRST_BATCH_LIMIT = 50;
const THREAD_PAGE = 25; // threads/search answers 25 threads per call
const LINK_LIFETIME_MS = 20 * HOUR_MS; // Discord's signed CDN links live ~24 h; counted as 20 h to be on the safe side
const MIN_OBSERVATION_MS = 6 * HOUR_MS; // a message rate is only trusted after this long of store-all observation
// Approximate time to open a conversation in the browser, based on the export timing run with Fake Discord.
const CONVERSATION_OPEN_MS = 100;
const THREAD_OPEN_MS = 1_500;

/**
 * How long `calls` reads take with one call every `paceMs` and at most `perHour` / `perDay` in any rolling hour / 24 h:
 * the reads go at the pace until a cap is reached, then wait until the window frees (an hour, or a day, after the
 * batch started). Pure.
 */
export function readDurationMs(calls, { perHour, perDay, paceMs = paceMsOf() }) {
  const n = Math.max(0, Math.ceil(calls));
  if (!n) return 0;
  const pace = Math.max(1, paceMs);
  const hourly = Math.max(1, Math.min(perHour, Math.floor(HOUR_MS / pace)));
  const daily = Math.max(1, Math.min(perDay, hourly * 24));
  const withinDay = (m) => {
    const fullHours = Math.floor((m - 1) / hourly);
    return fullHours * HOUR_MS + (m - fullHours * hourly) * pace;
  };
  const fullDays = Math.floor((n - 1) / daily);
  return fullDays * DAY_MS + withinDay(n - fullDays * daily);
}

function readIntervalMs(pacing) {
  return Number(pacing.minIntervalMs ?? config.reader.minIntervalMs) + Number(pacing.jitterMs ?? config.reader.jitterMs) / 2;
}

/** The reader's average time per call at its pacing (interval + half the jitter + the periodic pause, spread). */
export function paceMsOf(pacing = config.reader) {
  const defaults = config.reader;
  const every = Number(pacing.pauseEvery ?? defaults.pauseEvery);
  const pauseMin = Number(pacing.pauseMinMs ?? defaults.pauseMinMs);
  const pauseMax = Math.max(pauseMin, Number(pacing.pauseMaxMs ?? defaults.pauseMaxMs));
  const pause = every > 0 ? (pauseMin + pauseMax) / 2 / every : 0;
  return Math.max(1, Math.round(readIntervalMs(pacing) + pause));
}

/**
 * R2 (0.3.0): what this export will read, honestly, from what Solo knows (no Discord call).
 *   min     = one page per channel / DM / known thread with messages in the window + the thread listings: certain.
 *   likely  = pages from what is known per channel: messages already stored in the window (a previous export, the live
 *             store), a thread's own message_count, and for channels store-all has watched for 6 h or more, their
 *             observed message rate over the channel's lifetime in the window. A stored count alone can leave
 *             older pages unknown. History estimates report this and any pending thread discovery as uncertainty.
 *   media   = file downloads (Discord's CDN, not counted in the read caps) + the reads that refresh links that expire
 *             before the media phase reaches them (counted).
 *   duration at the export's share of the read caps, with reader pacing, browser work, and conversation delays.
 */
export async function estimateExport(opts, { accountId = null, caps = null, pacing = config.reader, paceMs = null, now = Date.now(), observationSince = null } = {}) {
  const { cursors, threadParents: parents, servers } = await planCursors(opts, accountId);
  const firstBatchOnly = opts.scope === "latest";
  const threadParents = firstBatchOnly ? 0 : parents;
  const pendingIds = cursors.filter((c) => c.state === "pending").map((c) => c.id);
  const dms = opts.includeDms !== false ? (await dmPanelChannels({ includeRequests: opts.includeRequests === true })).length : 0;
  const { after, upper } = idWindow(opts);
  const windowFrom = opts.from ? Date.parse(opts.from) : 0;
  const windowTo = opts.to ? Date.parse(opts.to) : now;
  const obsStart = observationSince ? Date.parse(observationSince) : null;
  const observedMs = obsStart ? now - obsStart : 0;

  const { rows: chans } = await q(
    `SELECT c.id::text, c.kind, c.type, c.last_message_id::text, (c.thread_meta->>'message_count')::int AS thread_count
       FROM channel c WHERE c.id = ANY($1::bigint[])`,
    [pendingIds]
  );
  const { rows: stored } = firstBatchOnly ? await q(
    `SELECT channel.id::text AS id, batch.n FROM unnest($1::bigint[]) AS channel(id)
       CROSS JOIN LATERAL (SELECT count(*)::int AS n FROM (
         SELECT id FROM message WHERE channel_id = channel.id ORDER BY id DESC LIMIT $2
       ) AS recent) AS batch`,
    [pendingIds, FIRST_BATCH_LIMIT]
  ) : await q(
    `SELECT channel_id::text AS id, count(*)::int AS scanned,
            count(*) FILTER (WHERE $3::bigint IS NULL OR id < $3)::int AS n
       FROM message WHERE channel_id = ANY($1::bigint[]) AND id > $2 GROUP BY channel_id`,
    [pendingIds, after, upper]
  );
  const storedBy = new Map(stored.map((row) => [row.id, row]));
  let observedBy = new Map();
  if (!firstBatchOnly && obsStart && observedMs >= MIN_OBSERVATION_MS) {
    const { rows: obs } = await q(
      `SELECT channel_id::text AS id, count(*)::int AS n FROM message
        WHERE channel_id = ANY($1::bigint[]) AND source IN ('realtime', 'backfill') AND created_at >= $2 GROUP BY channel_id`,
      [pendingIds, new Date(obsStart).toISOString()]
    );
    observedBy = new Map(obs.map((r) => [r.id, r.n]));
  }
  let likelyMessages = 0;
  let knownMessages = 0;
  let likelyPages = 0;
  let unknownChannels = 0;
  const interval = paceMs ?? readIntervalMs(pacing);
  let browserOpenMs = 0;
  for (const c of chans) {
    const known = storedBy.get(c.id)?.n || 0;
    const capped = c.kind === "guild" && SERVER_MESSAGE_TYPES.includes(c.type);
    const limit = firstBatchOnly ? FIRST_BATCH_LIMIT : capped ? SERVER_CHANNEL_MESSAGE_LIMIT : Infinity;
    knownMessages += Math.min(known, limit);
    let estimate = known;
    let scanEstimate = storedBy.get(c.id)?.scanned || 0;
    let basis = firstBatchOnly && known > 0;
    if (c.kind === "thread" && Number.isInteger(c.thread_count)) {
      estimate = Math.max(estimate, c.thread_count + 1);
      scanEstimate = Math.max(scanEstimate, estimate);
      basis = true;
    } else if (observedBy.has(c.id)) {
      const perMs = observedBy.get(c.id) / observedMs;
      const created = Number((BigInt(c.id) >> 22n) + 1420070400000n);
      const last = c.last_message_id ? Number((BigInt(c.last_message_id) >> 22n) + 1420070400000n) : now;
      const span = Math.max(0, Math.min(windowTo, last) - Math.max(windowFrom, created));
      estimate = Math.max(estimate, Math.round(perMs * span));
      scanEstimate = Math.max(scanEstimate, Math.round(perMs * Math.max(0, Math.min(now, last) - Math.max(windowFrom, created))));
      basis = true;
    }
    if (!basis) unknownChannels += 1;
    const exported = Math.min(estimate, limit);
    const scanned = exported + Math.max(0, scanEstimate - estimate);
    likelyMessages += exported;
    likelyPages += firstBatchOnly ? 1 : exported === limit ? Math.ceil(scanned / PAGE) : Math.floor(scanned / PAGE) + 1;
    browserOpenMs += Math.max(0, (c.kind === "thread" ? THREAD_OPEN_MS : CONVERSATION_OPEN_MS) - interval);
  }
  // thread listings: active + archived per text / forum parent, 25 per call, from the threads Solo knows per parent
  const parentIds = firstBatchOnly ? [] : cursors.filter((c) => c.state !== "no_access").map((c) => c.id);
  const { rows: tcounts } = await q(
    `SELECT p.id::text, count(t.id)::int AS n FROM channel p
       LEFT JOIN channel t ON t.parent_id = p.id AND t.kind = 'thread' AND t.deleted_at IS NULL
      WHERE p.id = ANY($1::bigint[]) AND p.kind = 'guild' AND p.type = ANY($2::int[]) GROUP BY p.id`,
    [parentIds, THREAD_PARENT_TYPES]
  );
  const listings = tcounts.reduce((sum, r) => sum + 2 * (Math.floor(r.n / THREAD_PAGE) + 1), 0);
  // media: files known for these channels + the likely new ones at the attachment rate seen in stored messages
  let mediaKnown = 0;
  let mediaLikely = 0;
  if (opts.includeMedia !== false && firstBatchOnly) {
    mediaLikely = Math.round(likelyMessages * 0.05);
  } else if (opts.includeMedia !== false) {
    const { rows: m } = await q(
      `SELECT count(*) FILTER (WHERE kind IN ('attachment', 'embed', 'sticker'))::int AS files FROM media WHERE channel_id = ANY($1::bigint[])`,
      [pendingIds]
    );
    mediaKnown = m[0].files;
    // the attachment rate of what Solo already holds, once that is a real sample (else ~1 file per 20 messages)
    const rate = knownMessages >= 500 ? mediaKnown / knownMessages : 0.05;
    mediaLikely = mediaKnown + Math.round(Math.max(0, likelyMessages - knownMessages) * rate);
  }
  const minCalls = pendingIds.length + threadParents * 2;
  const likelyMessageCalls = Math.max(likelyPages, pendingIds.length) + Math.max(listings, threadParents * 2);
  const perHour = caps?.exportPerHour ?? caps?.perHour ?? 900;
  const perDay = caps?.exportPerDay ?? caps?.perDay ?? 7200;
  const pace = paceMs ?? paceMsOf(pacing);
  const readPacing = { perHour, perDay, paceMs: pace };
  // Browser waits can overlap the reader's minimum interval. Spread the excess over the planned reads so
  // time spent in the browser can also count toward a rate-cap window.
  const extraPages = Math.max(0, likelyPages - pendingIds.length);
  const browserMs = browserOpenMs + extraPages * Math.max(0, HISTORY_SCROLL_WAIT_MS - interval);
  const pacedBrowserDurationMs = (calls) => readDurationMs(calls, { ...readPacing, paceMs: pace + browserMs / Math.max(1, calls) });
  const { conversationDelayMinMs, conversationDelayMaxMs } = config.exporter;
  const switches = Math.max(0, pendingIds.length - 1);
  const expectedSwitchDelayMs = switches * (conversationDelayMinMs + conversationDelayMaxMs) / 2;
  const minMs = readDurationMs(minCalls, readPacing) + switches * conversationDelayMinMs;
  const messagesMs = pacedBrowserDurationMs(likelyMessageCalls) + expectedSwitchDelayMs;
  // links of files read more than ~20 h before the media phase starts are expired by then: one refresh read each
  const expiredShare = messagesMs > LINK_LIFETIME_MS ? 1 - LINK_LIFETIME_MS / messagesMs : 0;
  const mediaRefresh = firstBatchOnly ? 0 : Math.round(mediaLikely * expiredShare);
  const likelyCalls = likelyMessageCalls + mediaRefresh;
  return {
    dms,
    channels: pendingIds.length,
    noAccess: cursors.filter((c) => c.state === "no_access").length,
    threadParents,
    servers,
    ...(!firstBatchOnly && servers > 0 ? { serverChannelLimit: SERVER_CHANNEL_MESSAGE_LIMIT } : {}),
    messages: { known: knownMessages, likely: likelyMessages },
    unknownChannels,
    calls: { min: minCalls, likely: likelyCalls, threadListings: Math.max(listings, threadParents * 2), mediaRefresh },
    media: { known: mediaKnown, likely: mediaLikely },
    duration: {
      minMs,
      likelyMs: Math.ceil(pacedBrowserDurationMs(likelyCalls) + expectedSwitchDelayMs),
      basis: !firstBatchOnly && (unknownChannels > 0 || threadParents > 0) ? "minimum" : "estimated",
    },
    caps: { perHour, perDay, paceMs: pace },
    observationHours: Math.floor(observedMs / HOUR_MS),
    minCalls,
    minMinutes: Math.ceil(minMs / 60_000),
    fullHistory: !firstBatchOnly && !opts.from,
    ...(firstBatchOnly ? { messageLimit: FIRST_BATCH_LIMIT } : {}),
  };
}

/** Snapshot: (re)build this job's cursor rows from the current structure. Idempotent. */
export async function snapshotPhase(job, { accountId, progress }) {
  const { cursors } = await planCursors(job.options, accountId);
  let ord = 0;
  for (const c of cursors) {
    ord += 1;
    await q(
      `INSERT INTO export_cursor (job_id, channel_id, ord, state) VALUES ($1, $2, $3, $4)
       ON CONFLICT (job_id, channel_id) DO NOTHING`,
      [job.id, c.id, ord, c.state]
    );
  }
  const { rows: count } = await q("SELECT count(*)::int AS n FROM export_cursor WHERE job_id = $1", [job.id]);
  progress.set({ channelsTotal: count[0].n });
  hlog.info("snapshot", { job: job.id, channels: count[0].n });
}

/** Apply the current scope to checkpoints from older versions before continuing the job. */
export async function pruneVoiceCursors(job, progress) {
  const { rows: [counts] } = await q(
    `WITH removed AS (
       DELETE FROM export_cursor ec
       USING channel c LEFT JOIN channel parent ON parent.id = c.parent_id
       WHERE ec.job_id = $1 AND ec.channel_id = c.id
         AND ((c.kind = 'guild' AND c.type = ANY($2::int[]))
           OR (c.kind = 'thread' AND parent.kind = 'guild' AND parent.type = ANY($2::int[])))
       RETURNING ec.channel_id
     )
     SELECT (SELECT count(*)::int FROM removed) AS removed,
            count(*)::int AS "channelsTotal",
            count(*) FILTER (WHERE ec.state = ANY($3::text[]))::int AS "channelsDone",
            COALESCE(sum(ec.fetched) FILTER (WHERE ec.oldest_seen_id IS NOT NULL OR ec.state = ANY($3::text[])), 0) AS messages
       FROM export_cursor ec WHERE ec.job_id = $1
         AND NOT EXISTS (SELECT 1 FROM removed WHERE removed.channel_id = ec.channel_id)`,
    [job.id, VOICE_CHANNEL_TYPES, FINAL_CURSOR_STATES]
  );
  if (counts.removed || job.phase === "media" || job.phase === "build") {
    progress.set({ channelsTotal: counts.channelsTotal, channelsDone: counts.channelsDone, messages: Number(counts.messages), current: null });
  }
  if (counts.removed) hlog.info("removed voice channels from export", { job: job.id, channels: counts.removed });
}

async function storePage(messages, { guildId, includeMedia }) {
  if (!messages.length) return 0;
  const users = [];
  for (const m of messages) {
    if (m.author) users.push(m.author);
    for (const u of m.mentions || []) users.push(u);
    if (m.referenced_message?.author) users.push(m.referenced_message.author);
  }
  await upsertUsers(users);
  await upsertMessages(messages, "export", { guildId });
  if (includeMedia) await queueMedia(messages.flatMap((m) => collectMessageMedia(m)));
  return messages.length;
}

const THREAD_CATEGORIES = ["active", "archived"];
const listingFinished = (state) => state === "done" || state === "no_access";
const isSnowflake = (id) => typeof id === "string" && /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;

export async function hasPendingThreadDiscovery(jobId) {
  const { rowCount } = await q(
    `SELECT 1 FROM export_cursor ec JOIN channel c ON c.id = ec.channel_id
      WHERE ec.job_id = $1 AND ec.state <> 'no_access' AND c.kind = 'guild' AND c.type = ANY($2::int[])
        AND (ec.active_threads_state = 'pending' OR ec.archived_threads_state = 'pending') LIMIT 1`,
    [jobId, THREAD_PARENT_TYPES]
  );
  return rowCount > 0;
}

/** Threads: list every thread / forum post of each selected channel (active + archived). */
export async function threadsPhase(job, { reader, signal, progress }) {
  const opts = job.options;
  const { after, upper } = idWindow(opts);
  const { rows: parents } = await q(
    `SELECT ec.channel_id::text AS id, c.guild_id::text AS guild_id, c.name,
            ec.active_threads_state AS active, ec.archived_threads_state AS archived
       FROM export_cursor ec JOIN channel c ON c.id = ec.channel_id
      WHERE ec.job_id = $1 AND ec.state <> 'no_access' AND c.kind = 'guild'
        AND c.type = ANY($2::int[]) ORDER BY ec.ord`,
    [job.id, THREAD_PARENT_TYPES]
  );
  const report = (channelsTotal) => {
    const summary = { done: 0, noAccess: 0, failed: 0 };
    let parentsDone = 0;
    for (const parent of parents) {
      if (THREAD_CATEGORIES.every((kind) => listingFinished(parent[kind]))) parentsDone += 1;
      for (const kind of THREAD_CATEGORIES) {
        if (parent[kind] === "done") summary.done += 1;
        else if (parent[kind] === "no_access") summary.noAccess += 1;
        else if (parent[kind] === "error") summary.failed += 1;
      }
    }
    progress.set({ threadParents: parents.length, threadParentsDone: parentsDone, threadDiscovery: summary, ...(channelsTotal === undefined ? {} : { channelsTotal }) });
  };
  report();
  let nextOrd = (await q("SELECT COALESCE(max(ord), 0)::int AS m FROM export_cursor WHERE job_id = $1", [job.id])).rows[0].m;
  for (const parent of parents) {
    for (const kind of THREAD_CATEGORIES) {
      if (listingFinished(parent[kind])) continue;
      checkAbort(signal);
      progress.set({ current: { channelId: parent.id, name: parent.name, step: kind } });
      let state = "error";
      let listingError = "threads_page_limit";
      let offset = 0;
      let previousPage;
      for (let guard = 0; guard < 4000; guard += 1) {
        checkAbort(signal);
        const res = await reader.get(`/channels/${parent.id}/threads/search`, {
          archived: kind === "archived" ? "true" : "false",
          sort_by: "last_message_time",
          sort_order: "desc",
          limit: THREAD_PAGE,
          offset,
        }, { signal, budget: "export" });
        if (res.status === 401) throw new ReaderError("unauthorized");
        if (NO_ACCESS_CODES.has(res.discordCode ?? res.data?.code)) {
          state = "no_access";
          listingError = `threads_http_${res.status}`;
          break;
        }
        if (res.status !== 200) {
          listingError = `threads_http_${res.status}`;
          break;
        }
        const list = res.data?.threads;
        const signature = Array.isArray(list) ? list.map((thread) => thread?.id).join(",") : null;
        if (!Array.isArray(list) || list.length > THREAD_PAGE || typeof res.data.has_more !== "boolean" || signature === previousPage ||
          (res.data.has_more && !list.length) || list.some((t) => !isSnowflake(t?.id) ||
            ![10, 11, 12].includes(t.type) || (t.parent_id != null && t.parent_id !== parent.id))) {
          listingError = "threads_invalid_response";
          break;
        }
        previousPage = signature;
        // Keep idempotent writes even if a thread moves between pages or between active and archived.
        const unique = [...new Map(list.map((t) => [t.id, t])).values()];
        const candidates = unique.filter((t) => !upper || cmpId(t.id, upper) < 0);
        const inRange = candidates.filter((t) => !isSnowflake(t.last_message_id) || cmpId(t.last_message_id, after) > 0);
        const ids = new Set(inRange.map((t) => t.id));
        for (const t of candidates) noteThreadParent(t.id, parent.id);
        await upsertChannels(candidates.map((t) => ({ ...t, parent_id: parent.id,
          last_message_id: isSnowflake(t.last_message_id) ? t.last_message_id : null,
        })), { guildId: parent.guild_id });
        const firsts = (Array.isArray(res.data.first_messages) ? res.data.first_messages : []).filter((m) =>
          ids.has(String(m.channel_id)) && isSnowflake(m.id) && cmpId(m.id, after) > 0 && (!upper || cmpId(m.id, upper) < 0)
        );
        await storePage(firsts, { guildId: parent.guild_id, includeMedia: opts.includeMedia !== false });
        if (candidates.length) {
          const discovered = candidates.map((t) => ({ id: t.id, ord: ++nextOrd, relevant: ids.has(t.id),
            last_message_id: isSnowflake(t.last_message_id) ? t.last_message_id : null }));
          await q(
            `INSERT INTO export_cursor (job_id, channel_id, ord, state, discovered_last_message_id)
             SELECT $1, d.id, d.ord, 'pending', d.last_message_id
               FROM json_to_recordset($2::json) AS d(id bigint, ord int, relevant boolean, last_message_id bigint)
              WHERE d.relevant OR EXISTS (SELECT 1 FROM export_cursor WHERE job_id = $1 AND channel_id = d.id)
             ON CONFLICT (job_id, channel_id) DO UPDATE SET discovered_last_message_id =
               CASE WHEN EXCLUDED.discovered_last_message_id IS NULL THEN NULL
                    ELSE GREATEST(export_cursor.discovered_last_message_id, EXCLUDED.discovered_last_message_id) END`,
            [job.id, JSON.stringify(discovered)]
          );
        }
        offset += list.length;
        if (!res.data.has_more) {
          state = "done";
          listingError = null;
          break;
        }
      }
      parent[kind] = state;
      // An explicit parent permission denial applies to both listings on that parent.
      const deniesBoth = kind === "active" && state === "no_access" && !listingFinished(parent.archived);
      if (deniesBoth) parent.archived = "no_access";
      await q(
        `UPDATE export_cursor SET ${kind}_threads_state = $3, ${kind}_threads_error = $4, threads_listed = $5
          ${deniesBoth ? ", archived_threads_state = $3, archived_threads_error = $4" : ""}
         WHERE job_id = $1 AND channel_id = $2`,
        [job.id, parent.id, state, listingError, THREAD_CATEGORIES.every((category) => listingFinished(parent[category]))]
      );
      const { rows: [total] } = await q("SELECT count(*)::int AS n FROM export_cursor WHERE job_id = $1", [job.id]);
      report(total.n);
      if (state === "error") hlog.warn("thread listing incomplete", { channel: parent.id, category: kind, error: listingError });
    }
  }
  progress.set({ current: null });
}

/** Messages: read each conversation down to the export's start date. */
export async function messagesPhase(job, { reader, history, signal, progress }) {
  const opts = job.options;
  const firstBatchOnly = opts.scope === "latest";
  const { after: floor, upper } = idWindow(opts);
  const includeMedia = opts.includeMedia !== false;
  const { conversationDelayMinMs, conversationDelayMaxMs } = config.exporter;
  const { rows } = await q(
    `SELECT ec.channel_id::text AS id, ec.oldest_seen_id::text AS oldest_seen_id, ec.fetched, ec.state, ec.message_ids,
            ec.discovered_last_message_id, c.last_message_id,
            c.guild_id::text AS guild_id, g.name AS guild_name, c.kind, c.type, ec.history_stop,
            CASE WHEN c.kind = 'guild' THEN c.parent_id::text END AS category_id,
            forum.id::text AS forum_parent_id, (c.message_request OR c.spam) AS message_request,
            COALESCE(c.name, '') AS name
       FROM export_cursor ec LEFT JOIN channel c ON c.id = ec.channel_id
       LEFT JOIN guild g ON g.id = c.guild_id
       LEFT JOIN channel forum ON c.kind = 'thread' AND forum.id = c.parent_id AND forum.type IN (15, 16)
      WHERE ec.job_id = $1 ORDER BY min(ec.ord) OVER (PARTITION BY c.guild_id), ec.ord`,
    [job.id]
  );
  const finalStates = new Set(FINAL_CURSOR_STATES);
  let channelsDone = rows.filter((row) => finalStates.has(row.state)).length;
  let messages = rows.reduce((count, row) => count + (row.oldest_seen_id || finalStates.has(row.state) ? row.fetched : 0), 0);
  let limitedChannels = rows.filter((row) => row.history_stop === "limit").length;
  let partialChannels = rows.filter((row) => row.history_stop === "stalled").length;
  const incomplete = [];
  let openedConversation = false;
  progress.set({ channelsTotal: rows.length, channelsDone, messages, limitedChannels, partialChannels, incompleteChannels: 0, incompleteNames: [] });
  for (const row of rows) {
    if (finalStates.has(row.state)) continue;
    checkAbort(signal);
    const captured = firstBatchOnly && row.message_ids !== null;
    const reachedFloor = row.oldest_seen_id && cmpId(row.oldest_seen_id, floor) <= 0;
    const reachedForumStart = row.forum_parent_id && row.oldest_seen_id === row.id;
    const capped = !firstBatchOnly && row.kind === "guild" && SERVER_MESSAGE_TYPES.includes(row.type);
    const alreadyAtLimit = capped && row.fetched >= SERVER_CHANNEL_MESSAGE_LIMIT;
    const outsideThread = row.kind === "thread" && !firstBatchOnly && (
      (upper && cmpId(row.id, upper) >= 0) ||
      (row.discovered_last_message_id && cmpId(row.discovered_last_message_id, floor) <= 0 &&
        (!row.last_message_id || cmpId(row.last_message_id, floor) <= 0)));
    if (captured || reachedFloor || reachedForumStart || outsideThread || alreadyAtLimit) {
      await q("UPDATE export_cursor SET state = 'done', error = NULL, history_stop = $3 WHERE job_id = $1 AND channel_id = $2",
        [job.id, row.id, alreadyAtLimit ? "limit" : null]);
      if (alreadyAtLimit && row.history_stop !== "limit") limitedChannels += 1;
      progress.set({ channelsDone: ++channelsDone, limitedChannels });
      continue;
    }
    let checkpoint = row.oldest_seen_id;
    let fetched = checkpoint ? row.fetched : 0;
    let hitLimit = false;
    if (openedConversation && conversationDelayMaxMs > 0) {
      await wait(randomInt(conversationDelayMinMs, conversationDelayMaxMs + 1), undefined, { signal });
    }
    const blocked = blockError(reader);
    if (blocked) throw blocked;
    openedConversation = true;
    const onBatch = async (batch, oldest) => {
      checkAbort(signal);
      if (oldest && checkpoint && cmpId(oldest, checkpoint) >= 0) return;
      const unique = new Map(batch.map((message) => [message.id, message]));
      let inRange = Array.from(unique.values()).filter(({ id }) =>
        (!checkpoint || cmpId(id, checkpoint) < 0) && cmpId(id, floor) > 0 && (!upper || cmpId(id, upper) < 0));
      if (firstBatchOnly) inRange = inRange.sort((a, b) => cmpId(b.id, a.id)).slice(0, FIRST_BATCH_LIMIT);
      if (capped) {
        const remaining = SERVER_CHANNEL_MESSAGE_LIMIT - fetched;
        hitLimit = inRange.length >= remaining;
        if (inRange.length > remaining) {
          inRange = inRange.sort((a, b) => cmpId(b.id, a.id)).slice(0, remaining);
          oldest = inRange.at(-1).id;
        }
      }
      const stored = await storePage(inRange, { guildId: row.guild_id, includeMedia });
      await q("UPDATE export_cursor SET oldest_seen_id = $3, fetched = $4, message_ids = $5 WHERE job_id = $1 AND channel_id = $2", [
        job.id, row.id, oldest, fetched + stored, firstBatchOnly ? inRange.map(({ id }) => id) : null,
      ]);
      checkpoint = oldest;
      fetched += stored;
      messages += stored;
      progress.set({ messages, current: { channelId: row.id, name: row.name, fetched } });
      if (hitLimit) return false;
    };
    const attempts = capped ? 1 : 3;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      checkAbort(signal);
      progress.set({ current: { channelId: row.id, name: row.name, fetched } });
      await q("UPDATE export_cursor SET state = 'running', attempts = attempts + 1 WHERE job_id = $1 AND channel_id = $2", [job.id, row.id]);
      try {
        const state = await history.collect({
          channelId: row.id, channelName: row.name, guildId: row.guild_id, guildName: row.guild_name,
          categoryId: row.category_id, forumParentId: row.forum_parent_id, isThread: row.kind === "thread",
          messageRequest: row.message_request, checkpoint, floor, signal, onBatch, firstBatchOnly, scrollAttempts: capped ? 1 : 4,
        });
        checkAbort(signal);
        await q("UPDATE export_cursor SET state = $3, error = NULL, history_stop = $4 WHERE job_id = $1 AND channel_id = $2",
          [job.id, row.id, state, hitLimit ? "limit" : null]);
        if (hitLimit) limitedChannels += 1;
        progress.set({ channelsDone: ++channelsDone, limitedChannels });
        break;
      } catch (error) {
        if (!HISTORY_RETRY_CODES.has(error.code)) throw error;
        if (capped) {
          checkAbort(signal);
          await q("UPDATE export_cursor SET state = 'done', history_stop = 'stalled', error = NULL WHERE job_id = $1 AND channel_id = $2", [job.id, row.id]);
          progress.set({ channelsDone: ++channelsDone, partialChannels: ++partialChannels });
          hlog.warn("saved partial server channel history", { channel: row.id, fetched, error: error.code });
          await history.close?.().catch(() => {});
          break;
        }
        if (attempt < attempts - 1) continue;
        await q("UPDATE export_cursor SET state = 'error', error = $3 WHERE job_id = $1 AND channel_id = $2", [job.id, row.id, error.code]);
        incomplete.push(row.name || row.id);
        progress.set({ channelsDone: ++channelsDone, incompleteChannels: incomplete.length, incompleteNames: incomplete.slice(0, 5) });
      }
    }
  }
  progress.set({ current: null });
}

/** The reader's block as an error (B6): Discord refused the account, nothing more is fetched, not even from the CDN. */
export function blockError(reader) {
  const b = reader?.blocked;
  if (!b) return null;
  return Object.assign(new Error(b.code), { code: b.code, detail: b.kind, status: b.status ?? null, discordCode: b.discordCode ?? null });
}

export async function mediaPhase(job, { reader, signal, progress }) {
  await freezeExportMessages(job, signal);
  if (job.options.includeMedia === false) return;
  await prepareExportMedia(job, { signal, queue: true });
  let lastId = "0";
  for (;;) {
    checkAbort(signal);
    const { rows } = await q(
      `SELECT m.id, m.sha256, m.ext FROM export_job_media r JOIN media m USING (url_key)
       WHERE r.job_id = $1 AND m.status = 'done' AND m.id > $2 ORDER BY m.id LIMIT 500`, [job.id, lastId]
    );
    const missing = rows.filter((row) => {
      try { return !fs.statSync(mediaAbsPath(row.sha256, row.ext), { throwIfNoEntry: false })?.isFile(); }
      catch (error) { if (error.message === "bad_media_name") return true; throw error; }
    });
    if (missing.length) {
      await q("UPDATE media SET status = 'pending', error = NULL WHERE status = 'done' AND id = ANY($1::bigint[])", [missing.map((r) => r.id)]);
    }
    if (rows.length < 500) break;
    lastId = rows.at(-1).id;
  }
  const report = async () => {
    const { rows: [media] } = await q(
      `SELECT count(*) FILTER (WHERE status='done')::int AS done, count(*) FILTER (WHERE status='failed')::int AS failed,
              count(*) FILTER (WHERE status='too_large')::int AS "tooLarge", count(*) FILTER (WHERE status='blocked')::int AS blocked
         FROM export_job_media r JOIN media m USING (url_key) WHERE r.job_id = $1`, [job.id]
    );
    progress.set({ media });
  };
  const refreshed = new Map();
  const refreshUrl = async (row) => {
    if (!row.message_id || !row.channel_id) return null;
    const key = `${row.channel_id}/${row.message_id}`;
    if (!refreshed.has(key)) {
      const pending = reader.get(`/channels/${row.channel_id}/messages`, { around: row.message_id, limit: 1 }, { signal, budget: "export" }).then((res) => {
        if (res.status === 401) throw new ReaderError("unauthorized");
        const message = Array.isArray(res.data) ? res.data.find((m) => String(m.id) === row.message_id) : null;
        return new Map(collectMessageMedia(message).map((item) => [mediaUrlKey(item.url)?.slice(0, 2000), item.url]));
      });
      refreshed.set(key, pending);
    }
    return (await refreshed.get(key)).get(row.url_key) ?? null;
  };
  let attempted;
  do {
    checkAbort(signal);
    try {
      attempted = await downloadPendingMedia({ jobId: job.id, limit: 200, refreshUrl: job.options.scope === "latest" ? null : refreshUrl,
        signal, shouldStop: () => blockError(reader) });
    } finally {
      await report();
    }
  } while (attempted === 200);
}
