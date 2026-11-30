import { q, tx } from "../db/pool.js";
import { avatarUrl, collectMessageMedia, guildIconUrl, mediaUrlKey, queueMedia } from "../media/media.js";
import { snowflakeFromTime } from "../store/discord-store.js";

const SCAN_BATCH = 1000;
export const SERVER_CHANNEL_MESSAGE_LIMIT = 1_000;
export const SERVER_MESSAGE_TYPES = [0, 5];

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
         ) selected WHERE ec.job_id = $1 ON CONFLICT DO NOTHING`,
        [job.id, after, upper, latest, SERVER_MESSAGE_TYPES, SERVER_CHANNEL_MESSAGE_LIMIT]
      );
      await client.query("UPDATE export_job SET message_scope_ready = true WHERE id = $1", [job.id]);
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

export async function exportUsers(jobId, query = q) {
  const { rows } = await query(
    `WITH scoped AS (
       SELECT m.raw, m.author_id FROM export_job_message em JOIN message m ON m.id = em.message_id WHERE em.job_id = $1
     ), ids AS (
       SELECT author_id AS id FROM scoped WHERE author_id IS NOT NULL
       UNION SELECT CASE WHEN (mention->>'id') ~ '^[0-9]{1,19}$' THEN
         CASE WHEN (mention->>'id')::numeric <= 9223372036854775807 THEN (mention->>'id')::bigint END END FROM scoped
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(raw->'mentions') = 'array' THEN raw->'mentions' ELSE '[]'::jsonb END) mention
       UNION SELECT CASE WHEN (raw->'referenced_message'->'author'->>'id') ~ '^[0-9]{1,19}$' THEN
         CASE WHEN (raw->'referenced_message'->'author'->>'id')::numeric <= 9223372036854775807
         THEN (raw->'referenced_message'->'author'->>'id')::bigint END END FROM scoped
       UNION SELECT unnest(c.recipient_ids) FROM export_cursor ec JOIN channel c ON c.id = ec.channel_id WHERE ec.job_id = $1
       UNION SELECT user_id FROM relationship
       UNION SELECT discord_user_id FROM account WHERE id = 1
     )
     SELECT u.id::text, u.username, u.global_name, u.avatar, u.bot, u.raw FROM discord_user u JOIN ids ON ids.id = u.id`,
    [jobId]
  );
  return rows;
}

/** Reconcile the selected URLs with current message references. The ZIP uses the same collector as the downloader. */
export async function prepareExportMedia(job, { signal, queue = false } = {}) {
  return tx(async (client) => {
    const query = client.query.bind(client);
    const users = await exportUsers(job.id, query);
    const { rows: [{ avatar: accountAvatar, discord_user_id: accountId }] } = await query("SELECT avatar, discord_user_id FROM account WHERE id = 1");
    const { rows: guilds } = await query(
      `SELECT g.id, g.icon FROM guild g WHERE g.icon IS NOT NULL AND EXISTS (
         SELECT 1 FROM export_cursor ec JOIN channel c ON c.id = ec.channel_id WHERE ec.job_id = $1 AND c.guild_id = g.id)`,
      [job.id]
    );
    await query("DELETE FROM export_job_media WHERE job_id = $1", [job.id]);

    const add = async (items) => {
      const byKey = new Map();
      for (const item of items) {
        const key = mediaUrlKey(item.url)?.slice(0, 2000);
        if (key && !byKey.has(key)) byKey.set(key, { ...item, url_key: key });
      }
      const refs = [...byKey.values()];
      if (!refs.length) return;
      if (queue) await queueMedia(refs, { query, preserveExisting: true });
      await query(
        `INSERT INTO export_job_media (job_id, url_key, channel_id, message_id)
         SELECT $1, r.url_key, r.channel_id::bigint, r.message_id::bigint
         FROM json_to_recordset($2::json) AS r(url_key text, channel_id text, message_id text)
         ON CONFLICT DO NOTHING`,
        [job.id, JSON.stringify(refs)]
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
    const assets = [
      { url: avatarUrl(accountId, accountAvatar), kind: "avatar" },
      ...users.map((u) => ({ url: avatarUrl(u.id, u.avatar), kind: "avatar" })),
      ...guilds.map((g) => ({ url: guildIconUrl(g.id, g.icon), kind: "icon" })),
    ];
    for (let i = 0; i < assets.length; i += SCAN_BATCH) await add(assets.slice(i, i + SCAN_BATCH));
    signal?.throwIfAborted();
    return users;
  });
}
