import { q, tx } from "../db/pool.js";
import { avatarUrl, collectMessageMedia, guildIconUrl, mediaUrlKey, queueMedia } from "../media/media.js";
import { snowflakeFromTime } from "../store/discord-store.js";

const SCAN_BATCH = 1000;
export const LATEST_MESSAGE_LIMIT = 50;
export const SERVER_CHANNEL_MESSAGE_LIMIT = 1_000;
export const SERVER_MESSAGE_TYPES = [0, 5];
// Shared by the message, media, and ZIP queries. ec is the cursor and c is its channel.
export const ACCESSIBLE_EXPORT_CURSOR = `ec.state <> 'no_access' AND (c.kind <> 'thread' OR NOT EXISTS (
  SELECT 1 FROM export_cursor parent WHERE parent.job_id = ec.job_id AND parent.channel_id = c.parent_id AND parent.state = 'no_access'
))`;

export function effectiveEnd(options) {
  const until = Math.min(options.to ? Date.parse(options.to) : Infinity, options.historyUntil ? Date.parse(options.historyUntil) : Infinity);
  return Number.isFinite(until) ? new Date(until).toISOString() : null;
}

/** Snowflake bounds are exclusive. Include every ID in the first and last selected milliseconds. */
export function idWindow(options) {
  const after = options.from ? (BigInt(snowflakeFromTime(options.from)) - 1n).toString() : "0";
  const until = effectiveEnd(options);
  return { after, upper: until ? snowflakeFromTime(new Date(Date.parse(until) + 1)) : null };
}

export async function freezeExportMessages(job, signal) {
  const { after, upper } = idWindow(job.options);
  const latest = job.options.scope === "latest";
  await tx(async (client) => {
    signal?.throwIfAborted();
    const { rows: [state] } = await client.query("SELECT message_scope_ready FROM export_job WHERE id = $1 FOR UPDATE", [job.id]);
    if (!state.message_scope_ready) {
      await client.query("DELETE FROM export_job_message WHERE job_id = $1", [job.id]);
      await client.query(
        `INSERT INTO export_job_message (job_id, channel_id, message_id)
         SELECT ec.job_id, ec.channel_id, selected.id FROM export_cursor ec JOIN channel c ON c.id = ec.channel_id
         CROSS JOIN LATERAL (
           SELECT m.id FROM message m WHERE m.channel_id = ec.channel_id AND m.id > $2 AND ($3::bigint IS NULL OR m.id < $3)
             AND (NOT $4::boolean OR m.id = ANY(ec.message_ids))
           ORDER BY m.id DESC LIMIT CASE WHEN NOT $4 AND c.kind = 'guild' AND c.type = ANY($5::int[]) THEN $6::int END
         ) selected WHERE ec.job_id = $1 AND ${ACCESSIBLE_EXPORT_CURSOR} ON CONFLICT DO NOTHING`,
        [job.id, after, upper, latest, SERVER_MESSAGE_TYPES, SERVER_CHANNEL_MESSAGE_LIMIT]
      );
      await client.query("UPDATE export_job SET message_scope_ready = true WHERE id = $1", [job.id]);
    } else {
      // Checkpoints from earlier versions may already contain cached messages from denied channels.
      await client.query(
        `DELETE FROM export_job_message em USING export_cursor ec JOIN channel c ON c.id = ec.channel_id
          WHERE ec.job_id = $1 AND em.job_id = ec.job_id AND em.channel_id = ec.channel_id AND NOT (${ACCESSIBLE_EXPORT_CURSOR})`,
        [job.id]
      );
    }
    if (!latest) {
      await client.query(
        `UPDATE export_cursor ec SET history_stop = 'limit' FROM (
           SELECT em.channel_id FROM export_job_message em JOIN channel c ON c.id = em.channel_id
            WHERE em.job_id = $1 AND c.kind = 'guild' AND c.type = ANY($2::int[])
            GROUP BY em.channel_id HAVING count(*) >= $3
         ) capped WHERE ec.job_id = $1 AND ec.channel_id = capped.channel_id AND ec.history_stop IS NULL`,
        [job.id, SERVER_MESSAGE_TYPES, SERVER_CHANNEL_MESSAGE_LIMIT]
      );
    }
    signal?.throwIfAborted();
  });
}

async function scopedUsers(query, params, messages, recipients) {
  const { rows } = await query(
    `WITH scoped AS (
       ${messages}
     ), ids AS (
       SELECT author_id AS id FROM scoped WHERE author_id IS NOT NULL
       UNION SELECT CASE WHEN (mention->>'id') ~ '^[0-9]{1,19}$' THEN
         CASE WHEN (mention->>'id')::numeric <= 9223372036854775807 THEN (mention->>'id')::bigint END END FROM scoped
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(raw->'mentions') = 'array' THEN raw->'mentions' ELSE '[]'::jsonb END) mention
       UNION SELECT CASE WHEN (raw->'referenced_message'->'author'->>'id') ~ '^[0-9]{1,19}$' THEN
         CASE WHEN (raw->'referenced_message'->'author'->>'id')::numeric <= 9223372036854775807
         THEN (raw->'referenced_message'->'author'->>'id')::bigint END END FROM scoped
       UNION ${recipients}
       UNION SELECT user_id FROM relationship
       UNION SELECT discord_user_id FROM account WHERE id = 1
     )
     SELECT u.id::text, u.username, u.global_name, u.avatar, u.bot, u.raw FROM discord_user u JOIN ids ON ids.id = u.id`,
    params
  );
  return rows;
}

export function exportUsers(jobId, query = q) {
  return scopedUsers(query, [jobId],
    "SELECT m.raw, m.author_id FROM export_job_message em JOIN message m ON m.id = em.message_id WHERE em.job_id = $1",
    `SELECT unnest(c.recipient_ids) FROM export_cursor ec JOIN channel c ON c.id = ec.channel_id
      WHERE ec.job_id = $1 AND ${ACCESSIBLE_EXPORT_CURSOR}`);
}

async function exportAssets(query, users, guildScope, params) {
  const { rows: [account] } = await query("SELECT avatar, discord_user_id FROM account WHERE id = 1");
  const { rows: guilds } = await query(`SELECT g.id, g.icon FROM guild g WHERE g.icon IS NOT NULL AND EXISTS (${guildScope})`, params);
  return [
    { url: avatarUrl(account?.discord_user_id, account?.avatar), kind: "avatar" },
    ...users.map((u) => ({ url: avatarUrl(u.id, u.avatar), kind: "avatar" })),
    ...guilds.map((g) => ({ url: guildIconUrl(g.id, g.icon), kind: "icon" })),
  ];
}

function mediaRefs(items) {
  const byKey = new Map();
  for (const item of items) {
    const key = mediaUrlKey(item.url)?.slice(0, 2000);
    if (key && !byKey.has(key)) byKey.set(key, { ...item, url_key: key });
  }
  return [...byKey.values()];
}

export async function scanCachedExportMedia(options, channelIds, consume) {
  const { after, upper } = idWindow(options);
  const params = [channelIds, after, upper, options.scope === "latest", SERVER_MESSAGE_TYPES, SERVER_CHANNEL_MESSAGE_LIMIT, LATEST_MESSAGE_LIMIT];
  const messages = `SELECT selected.raw, selected.author_id FROM channel c
    CROSS JOIN LATERAL (
      SELECT m.raw, m.author_id FROM message m WHERE m.channel_id = c.id AND m.id > $2 AND ($3::bigint IS NULL OR m.id < $3)
      ORDER BY m.id DESC LIMIT CASE WHEN $4::boolean THEN $7::int
        WHEN c.kind = 'guild' AND c.type = ANY($5::int[]) THEN $6::int END
    ) selected WHERE c.id = ANY($1::bigint[])`;
  await tx(async (client) => {
    const query = client.query.bind(client);
    await query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const users = await scopedUsers(query, params, messages,
      "SELECT unnest(recipient_ids) FROM channel WHERE id = ANY($1::bigint[])");
    const assets = await exportAssets(query, users,
      "SELECT 1 FROM channel c WHERE c.guild_id = g.id AND c.id = ANY($1::bigint[])", [channelIds]);
    const collect = (items) => consume(query, mediaRefs(items));
    await query(`DECLARE estimate_export_media NO SCROLL CURSOR FOR ${messages}`, params);
    for (;;) {
      const { rows } = await query(`FETCH FORWARD ${SCAN_BATCH} FROM estimate_export_media`);
      await collect(rows.flatMap(({ raw }) => collectMessageMedia(raw, { includeAvatars: false })));
      if (rows.length < SCAN_BATCH) break;
    }
    for (let i = 0; i < assets.length; i += SCAN_BATCH) await collect(assets.slice(i, i + SCAN_BATCH));
  });
}

/** Reconcile the selected URLs with current message references. The ZIP uses the same collector as the downloader. */
export async function prepareExportMedia(job, { signal, queue = false } = {}) {
  return tx(async (client) => {
    const query = client.query.bind(client);
    const users = await exportUsers(job.id, query);
    const assets = await exportAssets(query, users, `SELECT 1 FROM export_cursor ec JOIN channel c ON c.id = ec.channel_id
      WHERE ec.job_id = $1 AND c.guild_id = g.id AND ${ACCESSIBLE_EXPORT_CURSOR}`, [job.id]);
    await query(`CREATE TEMP TABLE scoped_export_media (
      url_key text PRIMARY KEY, channel_id bigint, message_id bigint
    ) ON COMMIT DROP`);

    const add = async (items) => {
      const refs = mediaRefs(items);
      if (!refs.length) return;
      if (queue) await queueMedia(refs, { query, preserveExisting: true });
      await query(
        `INSERT INTO scoped_export_media (url_key, channel_id, message_id)
         SELECT r.url_key, r.channel_id::bigint, r.message_id::bigint
         FROM json_to_recordset($1::json) AS r(url_key text, channel_id text, message_id text)
         ON CONFLICT DO NOTHING`,
        [JSON.stringify(refs)]
      );
    };

    let channelId = "0";
    let messageId = "0";
    for (;;) {
      signal?.throwIfAborted();
      const { rows } = await query(
        `SELECT em.channel_id, em.message_id, m.raw FROM export_job_message em JOIN message m ON m.id = em.message_id
         WHERE em.job_id = $1 AND (em.channel_id, em.message_id) > ($2, $3)
         ORDER BY em.channel_id, em.message_id LIMIT $4`,
        [job.id, channelId, messageId, SCAN_BATCH]
      );
      await add(rows.flatMap(({ raw }) => collectMessageMedia(raw, { includeAvatars: false })));
      if (rows.length < SCAN_BATCH) break;
      ({ channel_id: channelId, message_id: messageId } = rows.at(-1));
    }
    for (let i = 0; i < assets.length; i += SCAN_BATCH) await add(assets.slice(i, i + SCAN_BATCH));
    await query(`DELETE FROM export_job_media r WHERE r.job_id = $1
      AND NOT EXISTS (SELECT 1 FROM scoped_export_media s WHERE s.url_key = r.url_key)`, [job.id]);
    await query(`INSERT INTO export_job_media (job_id, url_key, channel_id, message_id)
      SELECT $1, url_key, channel_id, message_id FROM scoped_export_media
      ON CONFLICT (job_id, url_key) DO UPDATE SET channel_id = EXCLUDED.channel_id, message_id = EXCLUDED.message_id`, [job.id]);
    signal?.throwIfAborted();
    return users;
  });
}
