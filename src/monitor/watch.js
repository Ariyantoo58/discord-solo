// The watch list (channels and DMs the owner follows closely: a text / forum channel covers its threads; "leads" and
// custom AI filters are ticked per entry) + small caches the ingest needs to resolve a thread to its parent and ids to
// names. 0.3.0: every message is stored anyway (store-all); "watched" decides the "dipantau saja" view, the AI, and
// the catch-up priority.
import { q, tx } from "../db/pool.js";
import { isDbId } from "../store/discord-store.js";

const watched = new Map(); // channelId -> { guildId, leads, leadsSince, filters: [{ filterId, since }] }
const threadParent = new Map(); // threadId -> parentId
const MAX_CACHE = 50_000;
// R3: guild text / announcement / voice / stage / forum / media channels, and DMs / group DMs
const WATCHABLE_GUILD_TYPES = [0, 2, 5, 13, 15, 16];

export async function loadWatch() {
  const { rows } = await q(
    `SELECT w.channel_id::text, w.guild_id::text, w.leads, w.leads_since,
            COALESCE(json_agg(json_build_object('filterId', wf.filter_id::text, 'since', wf.since) ORDER BY wf.filter_id)
                     FILTER (WHERE wf.filter_id IS NOT NULL), '[]'::json) AS filters
       FROM watch w LEFT JOIN watch_filter wf ON wf.channel_id = w.channel_id
      GROUP BY w.channel_id, w.guild_id, w.leads, w.leads_since`
  );
  watched.clear();
  for (const r of rows) {
    watched.set(r.channel_id, {
      guildId: r.guild_id,
      leads: r.leads,
      leadsSince: r.leads_since ? new Date(r.leads_since).toISOString() : null,
      filters: (r.filters || []).map((f) => ({ filterId: String(f.filterId), since: f.since ? new Date(f.since).toISOString() : null })),
    });
  }
  return listWatch();
}

export function listWatch() {
  return [...watched.entries()].map(([channelId, v]) => ({
    channelId,
    guildId: v.guildId,
    leads: v.leads,
    leadsSince: v.leadsSince,
    filters: v.filters.map((f) => f.filterId),
  }));
}

export function watchedGuildIds() {
  return [...new Set([...watched.values()].map((v) => v.guildId).filter(Boolean))];
}

export function noteThreadParent(threadId, parentId) {
  if (!threadId || !parentId) return;
  if (threadParent.size > MAX_CACHE) threadParent.clear();
  threadParent.set(String(threadId), String(parentId));
}

const notThread = new Set(); // ids of stored channels that are not threads (a channel never becomes a thread)

/** The parent of a thread channel, from cache or DB (null for a non-thread / unknown). */
export async function parentOf(channelId) {
  const id = String(channelId);
  if (threadParent.has(id)) return threadParent.get(id);
  if (notThread.has(id)) return null;
  const { rows } = await q("SELECT parent_id::text, kind FROM channel WHERE id = $1", [id]);
  const parent = rows[0]?.kind === "thread" ? rows[0].parent_id : null;
  if (parent) noteThreadParent(id, parent);
  else if (rows[0]) {
    // only a stored channel: an unknown one may still turn out to be a thread (looked up later)
    if (notThread.size > MAX_CACHE) notThread.clear();
    notThread.add(id);
  }
  return parent;
}

/** { watched, leads, leadsSince, filters, rootChannelId } for a channel id (a thread inherits its parent's watch). */
export async function watchInfo(channelId) {
  const id = String(channelId);
  const pick = (w, root) => ({ watched: true, leads: w.leads, leadsSince: w.leadsSince, filters: w.filters, rootChannelId: root });
  if (watched.has(id)) return pick(watched.get(id), id);
  const parent = await parentOf(id);
  if (parent && watched.has(parent)) return pick(watched.get(parent), parent);
  return { watched: false, leads: false, leadsSince: null, filters: [], rootChannelId: parent || id };
}

/** Synchronous "is this channel (or its parent thread root) watched?" from a channelInfo row (feed rows). */
export function isWatchedSync(channelId, info = null) {
  const id = String(channelId);
  if (watched.has(id)) return true;
  const parent = info?.kind === "thread" ? info.parent_id : threadParent.get(id);
  return Boolean(parent && watched.has(String(parent)));
}

/**
 * Replace the watch list. items: [{ channelId, leads?, filters?: [filterId] }] (a plain id = watched, no AI).
 * Guild text / announcement / voice / stage / forum / media channels and (R3) DMs / group DMs can be watched.
 * B4: leads are judged only for an entry the owner explicitly ticked (`leads: true`); leads_since keeps the moment
 * they were turned on. Custom filters likewise keep the moment each was assigned (`since`). Unknown filter ids are
 * dropped.
 */
export async function setWatch(items) {
  const list = items || [];
  const ids = [...new Set(list.map((i) => String(i?.channelId ?? i)).filter(isDbId))];
  const { rows } = await q(
    `SELECT id::text, guild_id::text FROM channel
      WHERE id = ANY($1::bigint[]) AND ((kind = 'guild' AND type = ANY($2::int[])) OR kind IN ('dm', 'group_dm'))`,
    [ids, WATCHABLE_GUILD_TYPES]
  );
  const byId = new Map(list.map((i) => [String(i?.channelId ?? i), i]));
  // one transaction, one save at a time (review 2026-11-27: two saves at once could interleave their deletes / inserts)
  await tx(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('discord_solo_watch'))");
    const { rows: known } = await client.query("SELECT id::text FROM ai_filter");
    const filterIds = new Set(known.map((r) => r.id));
    await client.query("DELETE FROM watch WHERE NOT (channel_id = ANY($1::bigint[]))", [rows.map((r) => r.id)]);
    for (const r of rows) {
      const item = byId.get(r.id);
      await client.query(
        `INSERT INTO watch (channel_id, guild_id, leads, leads_since) VALUES ($1, $2, $3::boolean, CASE WHEN $3::boolean THEN now() END)
         ON CONFLICT (channel_id) DO UPDATE SET guild_id = EXCLUDED.guild_id, leads = EXCLUDED.leads,
           leads_since = CASE WHEN EXCLUDED.leads AND watch.leads THEN COALESCE(watch.leads_since, now())
                              WHEN EXCLUDED.leads THEN now() END`,
        [r.id, r.guild_id, item?.leads === true]
      );
      const wanted = [...new Set((Array.isArray(item?.filters) ? item.filters : []).map(String))].filter((f) => filterIds.has(f));
      await client.query("DELETE FROM watch_filter WHERE channel_id = $1 AND NOT (filter_id = ANY($2::bigint[]))", [r.id, wanted]);
      for (const f of wanted) {
        await client.query("INSERT INTO watch_filter (channel_id, filter_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [r.id, f]);
      }
    }
  });
  return loadWatch();
}

const names = new Map(); // "c:<id>" | "g:<id>" | "u:<id>" -> name
const remember = (key, value) => {
  if (names.size > MAX_CACHE) names.clear();
  names.set(key, value);
};

export function forgetName(kind, id) {
  names.delete(`${kind}:${id}`);
}

export async function channelInfo(channelId) {
  const key = `c:${channelId}`;
  if (names.has(key)) return names.get(key);
  const { rows } = await q(
    `SELECT c.id::text, c.name, c.kind, c.type, c.guild_id::text, c.parent_id::text, p.name AS parent_name,
            g.name AS guild_name, c.recipient_ids, c.message_request, c.spam, c.closed_at,
            CASE WHEN c.kind IN ('dm', 'group_dm') THEN
              (SELECT string_agg(COALESCE(u.global_name, u.username), ', ') FROM discord_user u WHERE u.id = ANY(c.recipient_ids))
            END AS recipient_names
       FROM channel c LEFT JOIN channel p ON p.id = c.parent_id LEFT JOIN guild g ON g.id = c.guild_id
      WHERE c.id = $1`,
    [channelId]
  );
  const info = rows[0] || null;
  if (info && info.kind !== "dm" && info.kind !== "group_dm") remember(key, info);
  return info;
}

export async function userName(userId) {
  const key = `u:${userId}`;
  if (names.has(key)) return names.get(key);
  const { rows } = await q("SELECT COALESCE(global_name, username) AS name FROM discord_user WHERE id = $1", [userId]);
  const name = rows[0]?.name || null;
  if (name) remember(key, name);
  return name;
}
