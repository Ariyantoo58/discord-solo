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
import { avatarUrl, collectMessageMedia, guildIconUrl, mediaAbsPath, mediaRelPath, mediaUrlKey } from "../media/media.js";
import { compactMessage } from "./archive-format.js";
import { ACCESSIBLE_EXPORT_CURSOR, effectiveEnd, exportUsers, freezeExportMessages, LATEST_MESSAGE_LIMIT, prepareExportMedia, SERVER_CHANNEL_MESSAGE_LIMIT } from "./scope.js";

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

async function loadMedia(jobId) {
  const media = new Map();
  const files = new Map(); // relPath -> absPath
  let after = "";
  let skipped = 0;
  let lostPublished = false;
  let mediaBytes = 0;
  const mediaKeys = [];
  for (;;) {
    const { rows } = await q(
      `SELECT r.url_key, r.published_in_zip, m.kind, m.status, m.sha256, m.ext FROM export_job_media r LEFT JOIN media m USING (url_key)
        WHERE r.job_id = $1 AND r.url_key > $2 ORDER BY r.url_key LIMIT 5000`,
      [jobId, after]
    );
    if (!rows.length) break;
    for (const r of rows) {
      after = r.url_key;
      let abs = null;
      let rel = null;
      let size = 0;
      if (r.status === "done" && /^[a-f0-9]{64}$/.test(r.sha256 ?? "") && /^[a-z0-9]{1,8}$/.test(r.ext ?? "")) {
        abs = mediaAbsPath(r.sha256, r.ext);
        const stat = fs.statSync(abs, { throwIfNoEntry: false });
        if (stat?.isFile()) {
          rel = `media/${mediaRelPath(r.sha256, r.ext)}`;
          size = stat.size;
        }
      }
      if (rel) mediaKeys.push(r.url_key);
      else {
        skipped += 1;
        lostPublished ||= r.published_in_zip === true;
      }
      const entry = { path: rel, status: rel ? "done" : r.status === "done" ? "failed" : r.status ?? "missing" };
      media.set(r.url_key, entry);
      if (r.kind === "emoji") {
        const m = r.url_key.match(/\/emojis\/(\d+)\.(png|gif|webp)$/);
        if (m) media.set(`emoji:${m[1]}:${m[2]}`, entry);
      } else if (r.kind === "sticker") {
        const m = r.url_key.match(/\/stickers\/(\d+)\.\w+$/);
        if (m) media.set(`sticker:${m[1]}`, entry);
      }
      if (rel && !files.has(rel)) {
        files.set(rel, abs);
        mediaBytes += size;
      }
    }
  }
  return { media, files, skipped, mediaKeys, lostPublished, mediaBytes };
}

/** Lazily stream one channel's frozen message IDs in order. */
async function* scanChannel(jobId, channelId) {
  let last = "0";
  for (;;) {
    const { rows } = await q(
      `SELECT m.id::text, m.raw, m.deleted_at FROM export_job_message em JOIN message m ON m.id = em.message_id
        WHERE em.job_id = $1 AND em.channel_id = $2 AND em.message_id > $3 ORDER BY em.message_id LIMIT $4`,
      [jobId, channelId, last, SCAN_BATCH]
    );
    if (!rows.length) return;
    for (const r of rows) yield r;
    last = rows[rows.length - 1].id;
    if (rows.length < SCAN_BATCH) return;
  }
}

export async function buildArchive(job, { progress, signal, retryMedia = false }) {
  const opts = job.options;
  const latest = opts.scope === "latest";
  const includeMedia = opts.includeMedia !== false;
  const pageSize = config.exporter.pageSize;
  if (!retryMedia) await freezeExportMessages(job, signal);

  const { rows: account } = await q("SELECT discord_user_id::text AS id, username, global_name, avatar FROM account WHERE id = 1");
  const acc = account[0] || {};
  const { rows: cursors } = await q(
    `SELECT ec.channel_id::text AS id, ec.state, ec.error, ec.history_stop, c.kind, c.type, c.name, c.topic, c.position, c.nsfw,
            c.guild_id::text AS guild_id, c.parent_id::text AS parent_id, c.recipient_ids, c.thread_meta, c.raw,
            c.message_request, c.spam, ec.active_threads_state, ec.archived_threads_state, ec.active_threads_error, ec.archived_threads_error
       FROM export_cursor ec JOIN channel c ON c.id = ec.channel_id WHERE ec.job_id = $1 AND ${ACCESSIBLE_EXPORT_CURSOR} ORDER BY ec.ord`,
    [job.id]
  );
  const { rows: stats } = await q(
    `SELECT em.channel_id::text AS id, count(*)::int AS n, min(m.created_at) AS first, max(m.created_at) AS last
       FROM export_job_message em JOIN message m ON m.id = em.message_id WHERE em.job_id = $1 GROUP BY em.channel_id`, [job.id]
  );
  const statById = new Map(stats.map((s) => [s.id, s]));

  const userRows = includeMedia && !retryMedia ? await prepareExportMedia(job, { signal }) : await exportUsers(job.id);
  const { media, files, skipped, mediaKeys, lostPublished, mediaBytes } = includeMedia ? await loadMedia(job.id)
    : { media: new Map(), files: new Map(), skipped: 0, mediaKeys: [], lostPublished: false, mediaBytes: 0 };
  if (retryMedia && (lostPublished || !(skipped < job.progress.counts?.mediaSkipped))) return null;
  checkDisk(config.exporter.minFreeBytes);
  const mediaPath = (url) => media.get(mediaUrlKey(url)?.slice(0, 2000))?.path ?? null;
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
      ...(c.history_stop ? { historyStop: c.history_stop } : {}),
    };
  };
  const threadDiscovery = (c) => !latest && c.kind === "guild" ? { threadDiscovery: {
    active: { status: c.active_threads_state, error: c.active_threads_error },
    archived: { status: c.archived_threads_state, error: c.archived_threads_error },
  } } : {};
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
  const usedCategories = [...new Set(cursors.filter((c) => c.kind === "guild" && c.parent_id).map((c) => c.parent_id))];
  const { rows: categories } = await q(
    "SELECT id::text, guild_id::text, name, position FROM channel WHERE id = ANY($1::bigint[]) AND type = 4 AND deleted_at IS NULL ORDER BY position NULLS LAST, id",
    [usedCategories]
  );
  const guilds = guildRows.map((g) => {
    const top = cursors.filter((c) => c.guild_id === g.id && c.kind === "guild");
    const channels = top
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.name).localeCompare(String(b.name)))
      .map((c) => ({
        ...entryOf(c),
        ...threadDiscovery(c),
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
    mediaSkipped: skipped,
    users: Object.keys(users).length,
    limitedChannels: cursors.filter((c) => c.history_stop === "limit").length,
    partialChannels: cursors.filter((c) => c.history_stop === "stalled" || c.state === "error").length,
    failedThreadLists: latest ? 0 : cursors.reduce((n, c) => n + Number(c.active_threads_state === "error") + Number(c.archived_threads_state === "error"), 0),
  };
  const partialArchive = counts.partialChannels + counts.failedThreadLists + counts.mediaSkipped > 0;
  const manifest = {
    format: "discord-solo-archive/1",
    app: { name: APP_NAME, version: APP_VERSION },
    generatedAt: new Date().toISOString(),
    partial: partialArchive,
    account: { id: acc.id || null, username: acc.username || null, globalName: acc.global_name || null, avatar: mediaPath(avatarUrl(acc.id, acc.avatar)) },
    options: {
      scope: latest ? "latest" : opts.from || opts.to ? "range" : "all",
      ...(latest ? { messageLimit: LATEST_MESSAGE_LIMIT } : {}),
      ...(!latest && guildRows.length ? { serverChannelLimit: SERVER_CHANNEL_MESSAGE_LIMIT } : {}),
      from: opts.from || null,
      to: effectiveEnd(opts),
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
  const name = zipNameFor(acc.username);
  const zipName = partialArchive ? name.replace(/\.zip$/, "-parsial.zip") : name;
  const folder = zipName.slice(0, -4);
  const entryPath = (relative) => `${folder}/${relative}`;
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
  const addBuffer = (data, relative) => zip.addBuffer(data, entryPath(relative));
  addBuffer(viewerFile("index.html"), "index.html");
  addBuffer(viewerFile("viewer.js"), "assets/viewer.js");
  addBuffer(viewerFile("viewer.css"), "assets/viewer.css");
  addBuffer(Buffer.from(js("window.SOLO_ARCHIVE.manifest", manifest)), "data/manifest.js");
  addBuffer(Buffer.from(js("window.SOLO_ARCHIVE.users", users)), "data/users.js");
  addBuffer(Buffer.from(readme(manifest)), "README.txt");
  addBuffer(Buffer.from(JSON.stringify({ ...acc, exportedAt: manifest.generatedAt }, null, 2)), "json/account.json");
  addBuffer(Buffer.from(JSON.stringify(guildRows.map((g) => ({ id: g.id, name: g.name, present: g.present, raw: g.raw })), null, 2)), "json/guilds.json");
  addBuffer(
    Buffer.from(
      JSON.stringify(
        cursors.map((c) => ({ id: c.id, kind: c.kind, type: c.type, name: c.name, guildId: c.guild_id, parentId: c.parent_id, exportState: c.state, error: c.error, raw: c.raw,
          ...(c.history_stop ? { historyStop: c.history_stop } : {}),
          ...threadDiscovery(c),
        })),
        null,
        2
      )
    ),
    "json/channels.json"
  );
  addBuffer(Buffer.from(JSON.stringify(userRows.map((u) => u.raw ?? { id: u.id, username: u.username }), null, 2)), "json/users.json");
  const { rows: rels } = await q("SELECT user_id::text, type, nickname, since FROM relationship ORDER BY type, user_id");
  addBuffer(Buffer.from(JSON.stringify(rels, null, 2)), "json/relationships.json");
  addBuffer(
    Buffer.from(JSON.stringify({ format: manifest.format, app: manifest.app, jobId: job.id, options: manifest.options, partial: partialArchive, counts, startedAt: job.started_at, builtAt: manifest.generatedAt }, null, 2)),
    "json/export.json"
  );

  const totalChunks = cursors.reduce((sum, c) => sum + Math.ceil((statById.get(c.id)?.n || 0) / pageSize), 0);
  let chunksDone = 0;
  for (const c of cursors) {
    const s = statById.get(c.id);
    if (!s?.n) continue;
    const pages = Math.ceil(s.n / pageSize);
    const iterator = scanChannel(job.id, c.id);
    for (let n = 1; n <= pages; n += 1) {
      const pageNo = n;
      zip.addReadStreamLazy(entryPath(`data/c/${c.id}/${pageNo}.js`), { compress: true }, (cb) => {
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
    zip.addReadStreamLazy(entryPath(`json/messages/${c.id}.jsonl`), { compress: true }, (cb) => {
      const gen = async function* () {
        for await (const row of scanChannel(job.id, c.id)) {
          const raw = row.raw;
          const local = {};
          for (const { url, kind } of includeMedia ? collectMessageMedia(raw, { includeAvatars: false }) : []) {
            if (kind !== "attachment" && kind !== "embed") continue;
            const p = mediaPath(url);
            if (p) local[url] = p;
          }
          yield Buffer.from(`${JSON.stringify({ ...raw, _media: local, ...(row.deleted_at ? { _deleted_at: row.deleted_at } : {}) })}\n`, "utf8");
        }
      };
      cb(null, guarded(Readable.from(gen(), { objectMode: false })));
    });
  }
  for (const [rel, abs] of files) {
    zip.addReadStreamLazy(entryPath(rel), { compress: false }, (cb) => cb(null, guarded(fs.createReadStream(abs))));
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
  const sha256 = hash.digest("hex");
  // Publish the version in PostgreSQL after the file is complete. The old version stays available until then.
  const finalPath = path.join(config.exportDir, `${job.id}.${sha256}.zip`);
  try {
    fs.renameSync(partial, finalPath);
  } catch (error) {
    fs.rmSync(partial, { force: true });
    throw error;
  }
  blog.info("archive built", { job: job.id, bytes, messages: counts.messages, media: counts.media });
  return { zipName, zipPath: finalPath, bytes, sha256, counts, mediaKeys, mediaBytes };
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

function readme(manifest) {
  return [
    `${APP_NAME} ${APP_VERSION}: arsip akun Discord / Discord account archive`,
    `Akun / account: ${manifest.account.username || "-"}`,
    `Dibuat / generated: ${manifest.generatedAt}`,
    ...(manifest.partial ? [
      "Arsip parsial / Partial archive",
      `Riwayat parsial / Incomplete histories: ${manifest.counts.partialChannels}`,
      `Daftar thread gagal / Failed thread listings: ${manifest.counts.failedThreadLists}`,
      `Media dilewati / Skipped media: ${manifest.counts.mediaSkipped}`,
    ] : []),
    "",
    "Ekstrak ZIP ini, lalu buka index.html di dalam folder hasil ekstraksi (bisa offline).",
    "Extract this ZIP, then open index.html inside the extracted folder in a browser (works offline).",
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
