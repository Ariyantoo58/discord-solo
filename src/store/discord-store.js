// Persistence of Discord objects. Bulk upserts (one statement per batch, json_to_recordset) keep a 100-message page
// to a single round trip. Every raw object is kept; columns are only what the UI / export query on.
import { q } from "../db/pool.js";
import { deepSanitizeDbStrings, sanitizeDbString } from "../util/db-safe-string.js";

const SNOWFLAKE = /^\d{1,25}$/;
export const isSnowflake = (v) => typeof v === "string" && SNOWFLAKE.test(v);
/** An id from a request that fits Postgres' bigint (19 digits above 2^63-1 would turn a lookup into a 500). */
export const isDbId = (v) => typeof v === "string" && /^\d{1,19}$/.test(v) && BigInt(v) <= 9223372036854775807n;
const sf = (v) => (v === null || v === undefined ? null : isSnowflake(String(v)) ? String(v) : null);
const text = (v, max = 4000) => (typeof v === "string" ? sanitizeDbString(v).slice(0, max) : null);
const ts = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/** A Discord snowflake -> its creation time (ISO). */
export function snowflakeTime(id) {
  try {
    return new Date(Number((BigInt(id) >> 22n) + 1420070400000n)).toISOString();
  } catch {
    return null;
  }
}

/** The smallest snowflake at or after `date` (for after= paging from a date). */
export function snowflakeFromTime(date) {
  const ms = BigInt(Math.max(1420070400000, new Date(date).getTime()));
  return ((ms - 1420070400000n) << 22n).toString();
}

export function channelKind(type) {
  if (type === 1) return "dm";
  if (type === 3) return "group_dm";
  if (type === 10 || type === 11 || type === 12) return "thread";
  return "guild";
}

async function upsertRows(sql, rows) {
  if (!rows.length) return 0;
  const clean = deepSanitizeDbStrings(rows);
  const result = await q(sql, [JSON.stringify(clean)]);
  return result.rowCount;
}

export async function upsertUsers(users) {
  const rows = [];
  const seen = new Set();
  for (const u of users || []) {
    const id = sf(u?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push({
      id,
      username: text(u.username, 100),
      global_name: text(u.global_name, 100),
      discriminator: text(u.discriminator, 10),
      avatar: text(u.avatar, 100),
      bot: u.bot === true,
      raw: u,
    });
  }
  return upsertRows(
    `INSERT INTO discord_user (id, username, global_name, discriminator, avatar, bot, raw)
       SELECT r.id::bigint, r.username, r.global_name, r.discriminator, r.avatar, r.bot, r.raw
         FROM json_to_recordset($1::json) AS r(id text, username text, global_name text, discriminator text, avatar text, bot boolean, raw jsonb)
     ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, global_name = EXCLUDED.global_name,
       discriminator = EXCLUDED.discriminator, avatar = EXCLUDED.avatar, bot = EXCLUDED.bot, raw = EXCLUDED.raw,
       updated_at = now()`,
    rows
  );
}

/** A READY / GUILD_CREATE guild (user-account shape: fields under `properties`, or top-level). */
export function normalizeGuild(g) {
  const p = g?.properties || g || {};
  const id = sf(g?.id ?? p.id);
  if (!id) return null;
  const memberCount = [g?.member_count, p.member_count, g?.approximate_member_count].find(
    (v) => Number.isInteger(v) && v >= 0
  );
  return {
    id,
    name: text(p.name ?? g?.name, 200),
    icon: text(p.icon ?? g?.icon, 100),
    owner_id: sf(p.owner_id ?? g?.owner_id),
    member_count: memberCount ?? null,
    large: typeof g?.large === "boolean" ? g.large : typeof p.large === "boolean" ? p.large : null,
    joined_at: ts(g?.joined_at),
    roles: Array.isArray(g?.roles) ? g.roles : null,
    raw: {
      ...g,
      channels: undefined,
      threads: undefined,
      members: undefined,
      presences: undefined,
      voice_states: undefined,
      partial_updates: undefined,
    },
  };
}

export async function upsertGuilds(guilds, memberRolesById = new Map(), { partial = false } = {}) {
  const rows = [];
  for (const g of guilds || []) {
    const n = normalizeGuild(g);
    if (!n) continue;
    rows.push({ ...n, member_roles: memberRolesById.get(n.id) ?? null });
  }
  // A READY guild in data_mode "partial" (the client sent its cached guild versions) carries only what changed: what
  // it lacks (icon, properties in raw, roles) stays as stored instead of being blanked.
  const icon = partial ? "COALESCE(EXCLUDED.icon, guild.icon)" : "EXCLUDED.icon";
  const raw = partial ? "COALESCE(guild.raw, '{}'::jsonb) || EXCLUDED.raw" : "EXCLUDED.raw";
  return upsertRows(
    `INSERT INTO guild (id, name, icon, owner_id, member_count, large, joined_at, roles, member_roles, raw, present, lost_at, lost_reason)
       SELECT r.id::bigint, r.name, r.icon, r.owner_id::bigint, r.member_count, r.large, r.joined_at::timestamptz,
              r.roles, r.member_roles, r.raw, true, NULL, NULL
         FROM json_to_recordset($1::json) AS r(id text, name text, icon text, owner_id text, member_count int,
              large boolean, joined_at text, roles jsonb, member_roles jsonb, raw jsonb)
     ON CONFLICT (id) DO UPDATE SET name = COALESCE(EXCLUDED.name, guild.name), icon = ${icon},
       owner_id = COALESCE(EXCLUDED.owner_id, guild.owner_id), member_count = COALESCE(EXCLUDED.member_count, guild.member_count),
       large = COALESCE(EXCLUDED.large, guild.large), joined_at = COALESCE(EXCLUDED.joined_at, guild.joined_at),
       roles = COALESCE(EXCLUDED.roles, guild.roles), member_roles = COALESCE(EXCLUDED.member_roles, guild.member_roles),
       raw = ${raw}, present = true, lost_at = NULL, lost_reason = NULL, updated_at = now()`,
    rows
  );
}

/** A partial READY guild's changed / deleted roles merged into the stored role list. */
export async function mergeGuildRoles(guildId, changed = [], deletedIds = []) {
  if (!changed.length && !deletedIds.length) return;
  const { rows } = await q("SELECT roles FROM guild WHERE id = $1", [guildId]);
  const byId = new Map((Array.isArray(rows[0]?.roles) ? rows[0].roles : []).map((r) => [String(r?.id), r]));
  for (const id of deletedIds) byId.delete(String(id));
  for (const r of changed) if (r?.id) byId.set(String(r.id), r);
  await q("UPDATE guild SET roles = $2, updated_at = now() WHERE id = $1", [guildId, JSON.stringify(deepSanitizeDbStrings([...byId.values()]))]);
}

/**
 * A full READY guild lists every channel it has: a stored channel of that guild that is not listed was deleted while
 * Solo was away. (Threads are not listed in full by READY, only the joined active ones: they are never touched here.)
 */
export async function markGuildChannelsDeletedExcept(guildId, listedIds) {
  const { rows } = await q(
    `UPDATE channel SET deleted_at = now(), updated_at = now()
      WHERE guild_id = $1 AND kind = 'guild' AND deleted_at IS NULL AND NOT (id = ANY($2::bigint[])) RETURNING id::text`,
    [guildId, listedIds]
  );
  return rows.map((r) => r.id);
}

/** Does the DB hold any channel of this guild (a partial READY needs a stored structure to apply its changes to)? */
export async function guildHasChannels(guildId) {
  const { rows } = await q("SELECT 1 FROM channel WHERE guild_id = $1 AND kind = 'guild' LIMIT 1", [guildId]);
  return rows.length > 0;
}

/** Guilds the DB has as present but `presentIds` lacks -> lost. Returns the newly lost rows. */
export async function markGuildsLostExcept(presentIds, reason) {
  const { rows } = await q(
    `UPDATE guild SET present = false, lost_at = now(), lost_reason = $2, updated_at = now()
      WHERE present AND NOT (id = ANY($1::bigint[])) RETURNING id::text, name`,
    [presentIds, reason]
  );
  return rows;
}

export async function markGuildLost(guildId, reason) {
  const { rows } = await q(
    `UPDATE guild SET present = false, lost_at = now(), lost_reason = $2, updated_at = now()
      WHERE id = $1 AND present RETURNING id::text, name`,
    [guildId, reason]
  );
  return rows[0] || null;
}

function channelRow(c, { guildId = null } = {}) {
  const id = sf(c?.id);
  if (!id || !Number.isInteger(c?.type)) return null;
  const kind = channelKind(c.type);
  const meta = c.thread_metadata
    ? {
        ...c.thread_metadata,
        message_count: c.message_count ?? null,
        member_count: c.member_count ?? null,
        applied_tags: c.applied_tags ?? [],
      }
    : null;
  const recipients = Array.isArray(c.recipient_ids)
    ? c.recipient_ids
    : Array.isArray(c.recipients)
      ? c.recipients.map((r) => r?.id)
      : null;
  const isPrivate = kind === "dm" || kind === "group_dm";
  return {
    id,
    guild_id: sf(c.guild_id) ?? sf(guildId),
    parent_id: sf(c.parent_id),
    kind,
    type: c.type,
    name: text(c.name, 200),
    topic: text(c.topic, 2000),
    position: Number.isInteger(c.position) ? c.position : null,
    nsfw: typeof c.nsfw === "boolean" ? c.nsfw : null,
    last_message_id: sf(c.last_message_id),
    owner_id: sf(c.owner_id),
    recipient_ids: recipients ? recipients.map(sf).filter(Boolean) : null,
    thread_meta: meta,
    permission_overwrites: Array.isArray(c.permission_overwrites) ? c.permission_overwrites : null,
    // R2: Discord's own flags of a private channel (absent on some shapes: then the stored value is kept)
    message_request: isPrivate && typeof c.is_message_request === "boolean" ? c.is_message_request : null,
    spam: isPrivate && typeof c.is_spam === "boolean" ? c.is_spam : null,
    raw: c,
  };
}

/**
 * Insert or refresh channels. Every path that hands a private channel here (READY, READY_SUPPLEMENTAL, CHANNEL_CREATE /
 * UPDATE, a new message in it) means it is in the Direct Messages panel now: a closed DM is reopened.
 */
export async function upsertChannels(channels, { guildId = null } = {}) {
  const rows = (channels || []).map((c) => channelRow(c, { guildId })).filter(Boolean);
  return upsertRows(
    `INSERT INTO channel (id, guild_id, parent_id, kind, type, name, topic, position, nsfw, last_message_id, owner_id,
                          recipient_ids, thread_meta, permission_overwrites, raw, deleted_at, message_request, spam,
                          closed_at, listed_at)
       SELECT r.id::bigint, r.guild_id::bigint, r.parent_id::bigint, r.kind, r.type, r.name, r.topic, r.position, r.nsfw,
              r.last_message_id::bigint, r.owner_id::bigint, r.recipient_ids::bigint[], r.thread_meta,
              r.permission_overwrites, r.raw, NULL, COALESCE(r.message_request, false), COALESCE(r.spam, false),
              NULL, CASE WHEN r.kind IN ('dm', 'group_dm') THEN now() END
         FROM json_to_recordset($1::json) AS r(id text, guild_id text, parent_id text, kind text, type int, name text,
              topic text, position int, nsfw boolean, last_message_id text, owner_id text, recipient_ids text[],
              thread_meta jsonb, permission_overwrites jsonb, raw jsonb, message_request boolean, spam boolean)
     ON CONFLICT (id) DO UPDATE SET guild_id = COALESCE(EXCLUDED.guild_id, channel.guild_id),
       parent_id = EXCLUDED.parent_id, kind = EXCLUDED.kind, type = EXCLUDED.type,
       name = COALESCE(EXCLUDED.name, channel.name), topic = EXCLUDED.topic, position = EXCLUDED.position,
       nsfw = COALESCE(EXCLUDED.nsfw, channel.nsfw),
       last_message_id = GREATEST(EXCLUDED.last_message_id, channel.last_message_id),
       owner_id = COALESCE(EXCLUDED.owner_id, channel.owner_id),
       recipient_ids = COALESCE(EXCLUDED.recipient_ids, channel.recipient_ids),
       thread_meta = COALESCE(EXCLUDED.thread_meta, channel.thread_meta),
       permission_overwrites = COALESCE(EXCLUDED.permission_overwrites, channel.permission_overwrites),
       message_request = CASE WHEN (EXCLUDED.raw ? 'is_message_request') THEN EXCLUDED.message_request ELSE channel.message_request END,
       spam = CASE WHEN (EXCLUDED.raw ? 'is_spam') THEN EXCLUDED.spam ELSE channel.spam END,
       closed_at = NULL, listed_at = COALESCE(EXCLUDED.listed_at, channel.listed_at),
       raw = EXCLUDED.raw, deleted_at = NULL, updated_at = now()`,
    rows
  );
}

export async function markChannelDeleted(channelId) {
  await q("UPDATE channel SET deleted_at = now(), updated_at = now() WHERE id = $1", [channelId]);
}

/** A forum post's opening message has the same ID as the thread. */
export async function needsForumStarter(threadId) {
  const { rowCount } = await q(
    `SELECT 1 FROM channel c WHERE c.id = $1 AND c.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM message m WHERE m.id = c.id)`,
    [threadId]
  );
  return rowCount > 0;
}

/** A private channel left the Direct Messages panel (closed on some device, or the group was left). */
export async function markPrivateChannelClosed(channelId) {
  const { rowCount } = await q(
    "UPDATE channel SET closed_at = now(), updated_at = now() WHERE id = $1 AND kind IN ('dm', 'group_dm') AND closed_at IS NULL",
    [channelId]
  );
  return rowCount > 0;
}

/** R2: a fresh READY + READY_SUPPLEMENTAL lists every open private channel: the others were closed meanwhile. */
export async function markPrivateChannelsClosedExcept(listedIds) {
  const { rows } = await q(
    `UPDATE channel SET closed_at = now(), updated_at = now()
      WHERE kind IN ('dm', 'group_dm') AND closed_at IS NULL AND NOT (id = ANY($1::bigint[])) RETURNING id::text`,
    [listedIds]
  );
  return rows.map((r) => r.id);
}

/** A message in a closed private channel puts it back in the panel (the official client shows it again). */
export async function reopenPrivateChannel(channelId) {
  const { rowCount } = await q(
    "UPDATE channel SET closed_at = NULL, updated_at = now() WHERE id = $1 AND kind IN ('dm', 'group_dm') AND closed_at IS NOT NULL",
    [channelId]
  );
  return rowCount > 0;
}

export async function bumpChannelLastMessage(channelId, messageId) {
  await q(
    "UPDATE channel SET last_message_id = GREATEST(last_message_id, $2::bigint), updated_at = now() WHERE id = $1",
    [channelId, messageId]
  );
}

export async function upsertRelationships(rels) {
  const rows = [];
  for (const r of rels || []) {
    const id = sf(r?.user_id ?? r?.id ?? r?.user?.id);
    if (!id || !Number.isInteger(r?.type)) continue;
    rows.push({ user_id: id, type: r.type, nickname: text(r.nickname, 100), since: ts(r.since) });
  }
  return upsertRows(
    `INSERT INTO relationship (user_id, type, nickname, since)
       SELECT r.user_id::bigint, r.type, r.nickname, r.since::timestamptz
         FROM json_to_recordset($1::json) AS r(user_id text, type int, nickname text, since text)
     ON CONFLICT (user_id) DO UPDATE SET type = EXCLUDED.type, nickname = EXCLUDED.nickname,
       since = COALESCE(EXCLUDED.since, relationship.since), updated_at = now()`,
    rows
  );
}

export async function replaceRelationships(rels) {
  const ids = (rels || []).map((r) => sf(r?.user_id ?? r?.id ?? r?.user?.id)).filter(Boolean);
  await q("DELETE FROM relationship WHERE NOT (user_id = ANY($1::bigint[]))", [ids]);
  return upsertRelationships(rels);
}

export async function removeRelationship(userId) {
  await q("DELETE FROM relationship WHERE user_id = $1", [userId]);
}

function messageRow(m, source, guildIdFallback) {
  const id = sf(m?.id);
  const channelId = sf(m?.channel_id);
  if (!id || !channelId) return null;
  return {
    id,
    channel_id: channelId,
    guild_id: sf(m.guild_id) ?? sf(guildIdFallback),
    author_id: sf(m.author?.id),
    type: Number.isInteger(m.type) ? m.type : 0,
    content: typeof m.content === "string" ? m.content : null,
    created_at: ts(m.timestamp) ?? snowflakeTime(id),
    edited_at: ts(m.edited_timestamp),
    raw: m,
    source,
  };
}

/**
 * Insert or refresh messages. A newer view replaces the stored raw; a stored deletion is kept; the first source
 * that saw a message stays its source.
 */
export async function upsertMessages(messages, source, { guildId = null } = {}) {
  const rows = (messages || []).map((m) => messageRow(m, source, guildId)).filter(Boolean);
  if (!rows.length) return { inserted: 0, total: 0 };
  const clean = deepSanitizeDbStrings(rows);
  const { rows: out } = await q(
    `INSERT INTO message (id, channel_id, guild_id, author_id, type, content, created_at, edited_at, raw, source)
       SELECT r.id::bigint, r.channel_id::bigint, r.guild_id::bigint, r.author_id::bigint, r.type, r.content,
              r.created_at::timestamptz, r.edited_at::timestamptz, r.raw, r.source
         FROM json_to_recordset($1::json) AS r(id text, channel_id text, guild_id text, author_id text, type int,
              content text, created_at text, edited_at text, raw jsonb, source text)
     ON CONFLICT (id) DO UPDATE SET content = EXCLUDED.content, edited_at = COALESCE(EXCLUDED.edited_at, message.edited_at),
       type = EXCLUDED.type, author_id = COALESCE(EXCLUDED.author_id, message.author_id),
       guild_id = COALESCE(EXCLUDED.guild_id, message.guild_id), raw = EXCLUDED.raw
     RETURNING (xmax = 0) AS inserted`,
    [JSON.stringify(clean)]
  );
  return { inserted: out.filter((r) => r.inserted).length, total: out.length };
}

export async function getMessageRaw(id) {
  const { rows } = await q("SELECT raw, deleted_at FROM message WHERE id = $1", [id]);
  return rows[0] || null;
}

export async function markMessageDeleted(id) {
  const { rowCount } = await q("UPDATE message SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL", [id]);
  return rowCount > 0;
}

export async function newestStoredMessageId(channelId) {
  const { rows } = await q("SELECT max(id)::text AS id FROM message WHERE channel_id = $1", [channelId]);
  return rows[0]?.id || null;
}

/** The catch-up checked this channel up to `messageId` (nothing newer was missing). */
export async function markChannelSeenUpTo(channelId, messageId) {
  if (!messageId) return;
  await q("UPDATE channel SET seen_last_message_id = GREATEST(seen_last_message_id, $2::bigint) WHERE id = $1", [channelId, messageId]);
}

export async function getAccount() {
  const { rows } = await q(
    `SELECT discord_user_id::text, username, global_name, avatar, email, first_connected_at, last_login_at, last_ready_at
       FROM account WHERE id = 1`
  );
  return rows[0] || {};
}

export async function saveAccountIdentity(user) {
  await q(
    `UPDATE account SET discord_user_id = $1, username = $2, global_name = $3, avatar = $4, email = COALESCE($5, email),
       first_connected_at = COALESCE(first_connected_at, now()), last_login_at = now(), updated_at = now() WHERE id = 1`,
    [user.id, text(user.username, 100), text(user.globalName ?? user.global_name, 100), text(user.avatar, 100), text(user.email, 200)]
  );
}

export async function touchAccountReady(user) {
  await q(
    `UPDATE account SET last_ready_at = now(), username = COALESCE($1, username), global_name = COALESCE($2, global_name),
       avatar = COALESCE($3, avatar), updated_at = now() WHERE id = 1`,
    [text(user?.username, 100), text(user?.global_name, 100), text(user?.avatar, 100)]
  );
}
