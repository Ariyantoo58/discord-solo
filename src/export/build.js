// Export build: local DB -> one ZIP (format discord-solo-archive/1, see FORMAT.md). Streamed with yazl; every
// chunk / jsonl / media entry is produced lazily when the zip reaches it (memory stays flat for huge accounts).
// Written to <id>.zip.partial and renamed only when complete.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import yazl from "yazl";
import config, { APP_NAME, APP_VERSION } from "../config.js";
import { q } from "../db/pool.js";
import log from "../log.js";
import { avatarUrl, guildIconUrl, mediaRelPath, mediaUrlKey } from "../media/media.js";
import { compactMessage } from "./archive-format.js";
import { FIRST_BATCH_LIMIT, firstBatchMediaKeys, idWindow } from "./harvest.js";

const blog = log.child("[export-build]");
const VIEWER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "viewer");
const SCAN_BATCH = 1000;

const js = (assign, value) => `window.SOLO_ARCHIVE = window.SOLO_ARCHIVE || {};\n${assign} = ${JSON.stringify(value)};\n`;

function safeSlug(text) {
  return (
    String(text || "akun")
      .normalize("NFKD")
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "akun"
  );
}

export function zipNameFor(username, date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}`;
  return `discord-export-${safeSlug(username)}-${stamp}.zip`;
}

function checkDisk(minFree) {
  fs.mkdirSync(config.exportDir, { recursive: true });
  if (typeof fs.statfsSync !== "function" || !minFree) return;
  const st = fs.statfsSync(config.exportDir);
  const free = Number(st.bavail) * Number(st.bsize);
  if (free < minFree) throw Object.assign(new Error("disk_full"), { code: "disk_full", free });
}

async function loadMedia(channelIds, urlKeys) {
  const media = new Map();
  const files = new Map(); // relPath -> absPath
  let lastId = 0;
  for (;;) {
    const { rows } = await q(
      `SELECT id, url_key, kind, status, sha256, ext FROM media
        WHERE id > $1 AND ${urlKeys ? "url_key = ANY($2::text[])" : "(channel_id = ANY($2::bigint[]) OR kind IN ('avatar', 'icon', 'emoji', 'sticker'))"}
        ORDER BY id LIMIT 5000`,
      [lastId, urlKeys ?? channelIds]
    );
    if (!rows.length) break;
    for (const r of rows) {
      lastId = r.id;
      let rel = r.status === "done" && r.sha256 && r.ext ? `media/${mediaRelPath(r.sha256, r.ext)}` : null;
      // A row marked done whose file is gone (restored DB, cleaned folder) is reported missing, never a hung build.
      const abs = rel ? path.join(config.mediaDir, mediaRelPath(r.sha256, r.ext)) : null;
      if (abs && !fs.existsSync(abs)) rel = null;
      const entry = { path: rel, status: rel || r.status !== "done" ? r.status : "failed" };
      media.set(r.url_key, entry);
      if (r.kind === "emoji") {
        const m = r.url_key.match(/\/emojis\/(\d+)\.(png|gif|webp)$/);
        if (m) media.set(`emoji:${m[1]}:${m[2]}`, entry);
      } else if (r.kind === "sticker") {
        const m = r.url_key.match(/\/stickers\/(\d+)\.\w+$/);
        if (m) media.set(`sticker:${m[1]}`, entry);
      }
      if (rel) files.set(rel, abs);
    }
  }
  return { media, files };
}

/** Lazily stream rows of one channel in id order (keyset paging), bounded by [after, maxId]. */
async function* scanChannel(channelId, after, maxId, messageIds) {
  let last = after;
  for (;;) {
    const { rows } = await q(
      `SELECT id::text, raw, deleted_at FROM message WHERE channel_id = $1 AND id > $2 AND id <= $3
         AND ($5::bigint[] IS NULL OR id = ANY($5::bigint[])) ORDER BY id LIMIT $4`,
      [channelId, last, maxId, SCAN_BATCH, messageIds]
    );
    if (!rows.length) return;
    for (const r of rows) yield r;
    last = rows[rows.length - 1].id;
    if (rows.length < SCAN_BATCH) return;
  }
}

export async function buildArchive(job, { progress, signal }) {
  checkDisk(config.exporter.minFreeBytes);
  const opts = job.options;
  const firstBatchOnly = opts.scope === "latest";
  const includeMedia = opts.includeMedia !== false;
  const pageSize = config.exporter.pageSize;
  const { after, upper } = idWindow(opts);

  const { rows: account } = await q("SELECT discord_user_id::text AS id, username, global_name, avatar FROM account WHERE id = 1");
  const acc = account[0] || {};
  const { rows: cursors } = await q(
    `SELECT ec.channel_id::text AS id, ec.state, ec.error, c.kind, c.type, c.name, c.topic, c.position, c.nsfw,
            c.guild_id::text AS guild_id, c.parent_id::text AS parent_id, c.recipient_ids, c.thread_meta, c.raw,
            c.message_request, c.spam, ec.message_ids
       FROM export_cursor ec JOIN channel c ON c.id = ec.channel_id WHERE ec.job_id = $1 ORDER BY ec.ord`,
    [job.id]
  );
  const channelIds = cursors.map((c) => c.id);
  const messageIds = firstBatchOnly ? cursors.flatMap((c) => c.message_ids || []) : null;

  // Per-channel counts and bounds, frozen now (the realtime ingest may add messages while we build).
  const { rows: stats } = await q(
    `SELECT channel_id::text AS id, count(*)::int AS n, max(id)::text AS max_id, min(created_at) AS first, max(created_at) AS last
       FROM message WHERE channel_id = ANY($1::bigint[]) AND id > $2 AND ($3::bigint IS NULL OR id < $3)
         AND ($4::bigint[] IS NULL OR id = ANY($4::bigint[])) GROUP BY channel_id`,
    [channelIds, after, upper, messageIds]
  );
  const statById = new Map(stats.map((s) => [s.id, s]));

  const urlKeys = includeMedia && firstBatchOnly ? await firstBatchMediaKeys(messageIds) : null;
  const { media, files } = includeMedia ? await loadMedia(channelIds, urlKeys) : { media: new Map(), files: new Map() };
  const mediaPath = (url) => (url ? media.get(mediaUrlKey(url))?.path || null : null);

  // Users: authors in scope, DM recipients, friends, the account.
  const { rows: userRows } = await q(
    `WITH scoped AS (SELECT raw, author_id FROM message WHERE channel_id = ANY($1::bigint[])
                       AND ($3::bigint[] IS NULL OR id = ANY($3::bigint[]))),
          ids AS (
            SELECT author_id AS id FROM scoped WHERE author_id IS NOT NULL
            UNION SELECT (m->>'id')::bigint FROM scoped, jsonb_array_elements(scoped.raw->'mentions') AS m
              WHERE jsonb_typeof(scoped.raw->'mentions') = 'array' AND (m->>'id') ~ '^[0-9]{1,25}$'
            UNION SELECT (raw->'referenced_message'->'author'->>'id')::bigint FROM scoped
              WHERE (raw->'referenced_message'->'author'->>'id') ~ '^[0-9]{1,25}$'
            UNION SELECT unnest(recipient_ids) FROM channel WHERE id = ANY($1::bigint[])
            UNION SELECT user_id FROM relationship
            UNION SELECT $2::bigint)
     SELECT u.id::text, u.username, u.global_name, u.avatar, u.bot, u.raw FROM discord_user u JOIN ids ON ids.id = u.id`,
    [channelIds, acc.id || "0", messageIds]
  );
  const users = {};
  for (const u of userRows) {
    users[u.id] = {
      n: u.global_name || u.username || "Unknown",
      u: u.username || "",
      a: mediaPath(avatarUrl(u.id, u.avatar)),
      ...(u.bot ? { b: true } : {}),
    };
  }

  // Manifest tree.
  const statusOf = (c) => {
    const n = statById.get(c.id)?.n || 0;
    if (c.state === "no_access") return "no_access";
    if (c.state === "error" || c.error) return "error";
    if (c.state === "skipped") return "skipped";
    if (c.state !== "done") return "error";
    return n > 0 ? "ok" : "empty";
  };
  const entryOf = (c) => {
    const s = statById.get(c.id);
    const n = s?.n || 0;
    return {
      id: c.id,
      type: c.type,
      name: c.name || (c.kind === "thread" ? "thread" : "channel"),
      count: n,
      pages: Math.ceil(n / pageSize),
      first: s?.first ? new Date(s.first).toISOString() : null,
      last: s?.last ? new Date(s.last).toISOString() : null,
      status: statusOf(c),
    };
  };
  const dms = cursors
    .filter((c) => c.kind === "dm" || c.kind === "group_dm")
    .map((c) => {
      const recipients = (c.recipient_ids || []).map(String);
      const name =
        c.name ||
        recipients
          .map((id) => users[id]?.n)
          .filter(Boolean)
          .join(", ") ||
        "Pesan langsung";
      // message / spam requests are only here when the owner opted in (they are not in the Direct Messages panel)
      return { ...entryOf(c), type: c.type, name, icon: null, recipients, ...(c.message_request ? { request: true } : {}), ...(c.spam ? { spam: true } : {}) };
    });
  const guildIds = [...new Set(cursors.filter((c) => c.guild_id).map((c) => c.guild_id))];
  const { rows: guildRows } = await q(
    "SELECT id::text, name, icon, present, raw, roles FROM guild WHERE id = ANY($1::bigint[]) ORDER BY name NULLS LAST, id",
    [guildIds]
  );
  const roles = {};
  for (const g of guildRows) {
    for (const r of Array.isArray(g.roles) ? g.roles : []) {
      if (r?.id && /^\d{1,25}$/.test(String(r.id)) && typeof r.name === "string") roles[String(r.id)] = { n: r.name.slice(0, 100) };
    }
  }
  const { rows: categories } = await q(
    "SELECT id::text, guild_id::text, name, position FROM channel WHERE guild_id = ANY($1::bigint[]) AND type = 4 AND deleted_at IS NULL ORDER BY position NULLS LAST, id",
    [guildIds]
  );
  const guilds = guildRows.map((g) => {
    const top = cursors.filter((c) => c.guild_id === g.id && c.kind === "guild");
    const channels = top
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.name).localeCompare(String(b.name)))
      .map((c) => ({
        ...entryOf(c),
        parentId: c.parent_id || null,
        position: c.position ?? 0,
        topic: c.topic || null,
        nsfw: Boolean(c.nsfw),
        threads: cursors
          .filter((t) => t.kind === "thread" && t.parent_id === c.id)
          .map((t) => ({
            ...entryOf(t),
            archived: Boolean(t.thread_meta?.archived),
            tags: tagNames(c.raw, t.thread_meta?.applied_tags),
          })),
      }));
    return {
      id: g.id,
      name: g.name || `Server ${g.id}`,
      icon: mediaPath(guildIconUrl(g.id, g.icon)),
      lost: !g.present,
      categories: categories.filter((k) => k.guild_id === g.id).map((k) => ({ id: k.id, name: k.name || "", position: k.position ?? 0 })),
      channels,
    };
  });

  const counts = {
    guilds: guilds.length,
    channels: cursors.filter((c) => c.kind === "guild").length,
    threads: cursors.filter((c) => c.kind === "thread").length,
    dms: dms.length,
    messages: stats.reduce((sum, s) => sum + s.n, 0),
    media: files.size,
    mediaSkipped: [...media.values()].filter((m) => m.status !== "done").length,
    users: Object.keys(users).length,
  };
  const manifest = {
    format: "discord-solo-archive/1",
    app: { name: APP_NAME, version: APP_VERSION },
    generatedAt: new Date().toISOString(),
    account: { id: acc.id || null, username: acc.username || null, globalName: acc.global_name || null, avatar: mediaPath(avatarUrl(acc.id, acc.avatar)) },
    options: {
      scope: firstBatchOnly ? "latest" : opts.from || opts.to ? "range" : "all",
      ...(firstBatchOnly ? { messageLimit: FIRST_BATCH_LIMIT } : {}),
      from: opts.from || null,
      to: opts.to || null,
      includeMedia,
      includeRequests: opts.includeRequests === true,
      ...(opts.preset ? { preset: opts.preset } : {}),
      guildIds: Array.isArray(opts.guildIds) ? opts.guildIds : null,
    },
    counts,
    pageSize,
    dms,
    guilds,
    roles,
  };

  // ---- the zip ----
  fs.mkdirSync(config.exportDir, { recursive: true });
  const partial = path.join(config.exportDir, `${job.id}.zip.partial`);
  const zip = new yazl.ZipFile();
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  const out = fs.createWriteStream(partial, { mode: 0o600 });
  // Every failure path settles `finished` (review #1): a lazy entry stream erroring, yazl's own errors, the output
  // file, or a cancel. Nothing in the build may throw into the event loop: an unhandled 'error' would end the app.
  let failBuild;
  const finished = new Promise((resolve, reject) => {
    failBuild = (error) => {
      reject(error);
      out.destroy();
    };
    out.on("close", resolve);
    out.on("error", reject);
    zip.outputStream.on("error", failBuild);
    zip.on("error", failBuild);
  });
  finished.catch(() => {});
  const onAbort = () => failBuild(Object.assign(new Error("cancelled"), { code: "cancelled" }));
  if (signal?.aborted) onAbort();
  signal?.addEventListener("abort", onAbort, { once: true });
  /** A lazy entry stream whose error fails the build instead of crashing the process. */
  const guarded = (stream) => {
    stream.once("error", (error) => failBuild(error));
    return stream;
  };
  zip.outputStream.on("data", (chunk) => {
    hash.update(chunk);
    bytes += chunk.length;
  });
  zip.outputStream.pipe(out);

  const viewerFile = (name) => fs.readFileSync(path.join(VIEWER_DIR, name));
  zip.addBuffer(viewerFile("index.html"), "index.html");
  zip.addBuffer(viewerFile("viewer.js"), "assets/viewer.js");
  zip.addBuffer(viewerFile("viewer.css"), "assets/viewer.css");
  zip.addBuffer(Buffer.from(js("window.SOLO_ARCHIVE.manifest", manifest)), "data/manifest.js");
  zip.addBuffer(Buffer.from(js("window.SOLO_ARCHIVE.users", users)), "data/users.js");
  zip.addBuffer(Buffer.from(readme(manifest)), "README.txt");
  zip.addBuffer(Buffer.from(JSON.stringify({ ...acc, exportedAt: manifest.generatedAt }, null, 2)), "json/account.json");
  zip.addBuffer(Buffer.from(JSON.stringify(guildRows.map((g) => ({ id: g.id, name: g.name, present: g.present, raw: g.raw })), null, 2)), "json/guilds.json");
  zip.addBuffer(
    Buffer.from(
      JSON.stringify(
        cursors.map((c) => ({ id: c.id, kind: c.kind, type: c.type, name: c.name, guildId: c.guild_id, parentId: c.parent_id, exportState: c.state, error: c.error, raw: c.raw })),
        null,
        2
      )
    ),
    "json/channels.json"
  );
  zip.addBuffer(Buffer.from(JSON.stringify(userRows.map((u) => u.raw ?? { id: u.id, username: u.username }), null, 2)), "json/users.json");
  const { rows: rels } = await q("SELECT user_id::text, type, nickname, since FROM relationship ORDER BY type, user_id");
  zip.addBuffer(Buffer.from(JSON.stringify(rels, null, 2)), "json/relationships.json");
  zip.addBuffer(
    Buffer.from(JSON.stringify({ format: manifest.format, app: manifest.app, jobId: job.id, options: manifest.options, counts, startedAt: job.started_at, builtAt: manifest.generatedAt }, null, 2)),
    "json/export.json"
  );

  const totalChunks = cursors.reduce((sum, c) => sum + Math.ceil((statById.get(c.id)?.n || 0) / pageSize), 0);
  let chunksDone = 0;
  for (const c of cursors) {
    const s = statById.get(c.id);
    if (!s?.n) continue;
    const pages = Math.ceil(s.n / pageSize);
    const batchIds = firstBatchOnly ? c.message_ids || [] : null;
    const iterator = scanChannel(c.id, after, s.max_id, batchIds);
    for (let n = 1; n <= pages; n += 1) {
      const pageNo = n;
      zip.addReadStreamLazy(`data/c/${c.id}/${pageNo}.js`, { compress: true }, (cb) => {
        const gen = async function* () {
          if (signal?.aborted) throw new Error("cancelled");
          const messages = [];
          while (messages.length < pageSize) {
            const next = await iterator.next();
            if (next.done) break;
            messages.push(safeCompact(next.value, { media, includeMedia }));
          }
          chunksDone += 1;
          progress.set({ build: { chunksDone, chunksTotal: totalChunks } });
          yield Buffer.from(`window.SOLO_ARCHIVE.page(${JSON.stringify(c.id)}, ${pageNo}, ${JSON.stringify(messages)});\n`, "utf8");
        };
        cb(null, guarded(Readable.from(gen(), { objectMode: false })));
      });
    }
    zip.addReadStreamLazy(`json/messages/${c.id}.jsonl`, { compress: true }, (cb) => {
      const gen = async function* () {
        for await (const row of scanChannel(c.id, after, s.max_id, batchIds)) {
          const raw = row.raw;
          const local = {};
          for (const url of urlsOf(raw)) {
            const p = media.get(mediaUrlKey(url))?.path;
            if (p) local[url] = p;
          }
          yield Buffer.from(`${JSON.stringify({ ...raw, _media: local, ...(row.deleted_at ? { _deleted_at: row.deleted_at } : {}) })}\n`, "utf8");
        }
      };
      cb(null, guarded(Readable.from(gen(), { objectMode: false })));
    });
  }
  for (const [rel, abs] of files) {
    zip.addReadStreamLazy(rel, { compress: false }, (cb) => cb(null, guarded(fs.createReadStream(abs))));
  }
  zip.end();
  try {
    await finished;
  } catch (error) {
    fs.rmSync(partial, { force: true });
    throw signal?.aborted ? Object.assign(new Error("cancelled"), { code: "cancelled" }) : error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  const zipName = zipNameFor(acc.username);
  const finalPath = path.join(config.exportDir, `${job.id}.zip`);
  fs.renameSync(partial, finalPath);
  const sha256 = hash.digest("hex");
  blog.info("archive built", { job: job.id, bytes, messages: counts.messages, media: counts.media });
  return { zipName, zipPath: finalPath, bytes, sha256, counts };
}

/** One stored message -> its archive form; a malformed raw object degrades to a minimal entry, never a failed export. */
function safeCompact(row, { media, includeMedia }) {
  try {
    return compactMessage(row.raw, { media, includeMedia, deletedAt: row.deleted_at });
  } catch (error) {
    blog.warn("message could not be converted; kept as text", { id: row.id, error: error?.message });
    return { id: String(row.id), a: "0", ty: 0, c: typeof row.raw?.content === "string" ? row.raw.content : "" };
  }
}

function tagNames(forumRaw, appliedTags) {
  const tags = Array.isArray(forumRaw?.available_tags) ? forumRaw.available_tags : [];
  const ids = new Set((appliedTags || []).map(String));
  return tags.filter((t) => ids.has(String(t.id))).map((t) => String(t.name));
}

function urlsOf(m) {
  const urls = [];
  const fromAtt = (list) => {
    for (const a of Array.isArray(list) ? list : []) if (a?.url) urls.push(a.url);
  };
  const fromEmb = (list) => {
    for (const e of Array.isArray(list) ? list : []) {
      for (const p of [e?.image, e?.thumbnail]) if (p?.proxy_url || p?.url) urls.push(p.proxy_url || p.url);
    }
  };
  fromAtt(m?.attachments);
  fromEmb(m?.embeds);
  for (const s of Array.isArray(m?.message_snapshots) ? m.message_snapshots : []) {
    fromAtt(s?.message?.attachments);
    fromEmb(s?.message?.embeds);
  }
  return urls;
}

function readme(manifest) {
  return [
    `${APP_NAME} ${APP_VERSION}: arsip akun Discord / Discord account archive`,
    `Akun / account: ${manifest.account.username || "-"}`,
    `Dibuat / generated: ${manifest.generatedAt}`,
    "",
    "CARA BUKA: ekstrak ZIP ini, lalu buka index.html di browser (tidak butuh internet).",
    "HOW TO OPEN: unzip, then open index.html in a browser (works offline).",
    "",
    "Isi / contents:",
    "  index.html, assets/        penampil arsip (viewer)",
    "  data/                      data untuk viewer (JS)",
    "  json/                      data mentah untuk mesin (raw Discord JSON; messages/<channelId>.jsonl)",
    "  media/                     semua file yang diunduh (lampiran, gambar, avatar)",
    "",
    `Pesan / messages: ${manifest.counts.messages}  Channel: ${manifest.counts.channels}  Thread: ${manifest.counts.threads}  DM: ${manifest.counts.dms}  Media: ${manifest.counts.media}`,
    "",
  ].join("\n");
}
