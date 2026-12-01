// Media: which files a message references, the queue (media table) and the SSRF-safe downloader.
// Downloads only from the Discord CDN host allowlist (https; http only in test mode), refuse private / loopback /
// link-local addresses (checked on the resolved IP that is actually connected to: no DNS rebinding), follow at most
// 3 redirects and re-check each, stop at the size cap, and store content-addressed (media/<aa>/<sha256>.<ext>).
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import config from "../config.js";
import { q, tx } from "../db/pool.js";
import log from "../log.js";

const mlog = log.child("[media]");
const MEDIA_PATH = /^[0-9a-f]{64}\.[a-z0-9]{1,8}$/;

function hostAllowed(hostname, port, patterns = config.discord.cdnHosts) {
  const host = hostname.toLowerCase();
  const hostPort = port ? `${host}:${port}` : host;
  return patterns.some((raw) => {
    const p = raw.toLowerCase();
    if (p.includes(":")) return hostPort === p;
    if (p.includes("*")) {
      const [prefix, suffix] = p.split("*");
      return host.startsWith(prefix) && host.endsWith(suffix) && host.length > prefix.length + suffix.length;
    }
    return host === p;
  });
}

/** Is this URL one we would ever download? (scheme + host allowlist; the IP check happens at connect time) */
export function isAllowedMediaUrl(raw, { allowHttp = config.discord.cdnAllowHttp, hosts = config.discord.cdnHosts } = {}) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) return false;
  return hostAllowed(url.hostname, url.port, hosts);
}

/** scheme://host/path without the signed query: the identity of a CDN file across re-signed URLs. */
export function mediaUrlKey(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return `${url.protocol}//${url.host.toLowerCase()}${url.pathname}`;
  } catch {
    return null;
  }
}

const PRIVATE_V4 = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];
const v4ToInt = (ip) => ip.split(".").reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;

export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const n = v4ToInt(ip);
    return PRIVATE_V4.some(([base, bits]) => (n & (~0 << (32 - bits))) >>> 0 === (v4ToInt(base) & (~0 << (32 - bits))) >>> 0);
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("::ffff:")) return isPrivateAddress(lower.slice(7));
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(lower);
  }
  return true;
}

/** dns.lookup that refuses private addresses (unless test mode allows them): the IP we connect to is the one checked. */
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true }, (error, addresses) => {
    if (error) return callback(error);
    const ok = addresses.filter((a) => config.discord.allowPrivateHosts || !isPrivateAddress(a.address));
    if (!ok.length) return callback(Object.assign(new Error("blocked_private_address"), { code: "EBLOCKED" }));
    if (options?.all) return callback(null, ok);
    return callback(null, ok[0].address, ok[0].family);
  });
}

const EXT_BY_TYPE = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "application/zip": "zip",
  "application/json": "json",
};

const SAFE_EXTS = new Set(
  (
    "png jpg jpeg gif webp avif bmp ico tif tiff mp4 webm mov mkv avi m4v mp3 ogg oga opus wav m4a flac aac pdf txt log md " +
    "csv tsv zip rar 7z gz tgz tar bz2 xz json doc docx xls xlsx ppt pptx odt ods odp rtf psd ai blend fbx obj glb gltf stl " +
    "unitypackage apk exe msi dmg iso ttf otf woff woff2 epub"
  ).split(" ")
);

function sniffExt(head) {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpg";
  if (head.length >= 6 && head.subarray(0, 6).toString("latin1").match(/^GIF8[79]a$/)) return "gif";
  if (head.length >= 12 && head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  if (head.length >= 5 && head.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  if (head.length >= 12 && head.subarray(4, 8).toString("latin1") === "ftyp") return "mp4";
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return "webm";
  if (head.length >= 4 && head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return "zip";
  return null;
}

function extFor({ head, contentType, filename }) {
  const sniffed = sniffExt(head);
  if (sniffed) return sniffed;
  const fromType = EXT_BY_TYPE[String(contentType || "").split(";")[0].trim().toLowerCase()];
  if (fromType) return fromType;
  const fromName = String(filename || "")
    .toLowerCase()
    .match(/\.([a-z0-9]{1,8})$/)?.[1];
  // Only extensions a browser will not run as a page / script (the archive links to these files from file://).
  if (fromName && SAFE_EXTS.has(fromName)) return fromName;
  return "bin";
}

export function mediaRelPath(sha256, ext) {
  return `${sha256.slice(0, 2)}/${sha256}.${ext}`;
}

export function mediaAbsPath(sha256, ext) {
  const file = `${sha256}.${ext}`;
  if (!MEDIA_PATH.test(file)) throw new Error("bad_media_name");
  return path.join(config.mediaDir, sha256.slice(0, 2), file);
}

/**
 * GET one URL into the media store. Resolves { sha256, ext, bytes, contentType } or throws an Error whose code is
 * blocked | too_large | http_<status> | timeout | network.
 */
export function downloadToStore(rawUrl, { maxBytes = config.media.maxBytes, timeoutMs = config.media.timeoutMs, filename = null, redirects = 0, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (!isAllowedMediaUrl(rawUrl)) return reject(Object.assign(new Error("blocked"), { code: "blocked" }));
    const url = new URL(rawUrl);
    const lib = url.protocol === "https:" ? https : http;
    fs.mkdirSync(path.join(config.mediaDir, "tmp"), { recursive: true });
    const tmp = path.join(config.mediaDir, "tmp", `${crypto.randomUUID()}.part`);
    let settled = false;
    const fail = (code, detail) => {
      if (settled) return;
      settled = true;
      fs.rm(tmp, { force: true }, () => {});
      reject(Object.assign(new Error(code), { code, detail }));
    };
    const req = lib.get(
      url,
      { lookup: safeLookup, timeout: timeoutMs, headers: { "user-agent": "Mozilla/5.0", accept: "*/*" }, signal },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirects >= 3) return fail("too_many_redirects");
          let next;
          try {
            next = new URL(res.headers.location, url).toString();
          } catch {
            return fail("blocked", "bad_redirect");
          }
          if (!isAllowedMediaUrl(next)) return fail("blocked", "redirect_off_allowlist");
          settled = true;
          return downloadToStore(next, { maxBytes, timeoutMs, filename, redirects: redirects + 1, signal }).then(resolve, reject);
        }
        if (status !== 200) {
          res.resume();
          return fail(`http_${status}`);
        }
        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          return fail("too_large");
        }
        const hash = crypto.createHash("sha256");
        const out = fs.createWriteStream(tmp, { mode: 0o600 });
        // A disk error (ENOSPC, EACCES) fails this download; it must never become an unhandled 'error' (review #3).
        out.on("error", (error) => {
          res.destroy();
          fail("store_failed", error?.code);
        });
        let bytes = 0;
        let head = Buffer.alloc(0);
        res.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes > maxBytes) {
            res.destroy();
            out.destroy();
            return fail("too_large");
          }
          if (head.length < 16) head = Buffer.concat([head, chunk.subarray(0, 16 - head.length)]);
          hash.update(chunk);
          // Backpressure: a slow disk pauses the download instead of buffering it in memory.
          if (!out.write(chunk)) {
            res.pause();
            out.once("drain", () => res.resume());
          }
        });
        res.on("error", () => {
          out.destroy();
          fail("network");
        });
        res.on("end", () => {
          if (settled) return;
          out.end(() => {
            if (settled) return;
            const sha256 = hash.digest("hex");
            const contentType = String(res.headers["content-type"] || "").slice(0, 100);
            const ext = extFor({ head, contentType, filename });
            const final = mediaAbsPath(sha256, ext);
            try {
              fs.mkdirSync(path.dirname(final), { recursive: true });
            } catch (error) {
              return fail("store_failed", error?.code);
            }
            fs.rename(tmp, final, (error) => {
              if (error) return fail("store_failed", error?.code);
              settled = true;
              resolve({ sha256, ext, bytes, contentType });
            });
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      fail("timeout");
    });
    req.on("error", (error) => fail(error?.code === "EBLOCKED" ? "blocked" : "network", error?.message));
  });
}

/** Stop (instead of crashing on ENOSPC) when the data disk is nearly full. */
export function assertFreeSpace(minFree = Math.min(config.exporter.minFreeBytes || 0, 1024 * 1024 * 1024)) {
  if (!minFree || typeof fs.statfsSync !== "function") return;
  fs.mkdirSync(config.mediaDir, { recursive: true });
  const st = fs.statfsSync(config.mediaDir);
  if (Number(st.bavail) * Number(st.bsize) < minFree) {
    throw Object.assign(new Error("disk_full"), { code: "disk_full" });
  }
}

/** Every file a raw Discord message references, as media rows to queue. */
export function collectMessageMedia(m, { includeAvatars = true } = {}) {
  const out = [];
  const channelId = m?.channel_id ? String(m.channel_id) : null;
  const messageId = m?.id ? String(m.id) : null;
  const add = (url, kind, extra = {}) => {
    if (typeof url !== "string" || !url) return;
    out.push({ url, kind, message_id: messageId, channel_id: channelId, ...extra });
  };
  const fromAttachments = (list) => {
    for (const a of Array.isArray(list) ? list : []) {
      add(a?.url || a?.proxy_url, "attachment", {
        filename: a?.filename ?? null,
        content_type: a?.content_type ?? null,
        declared_size: Number.isFinite(a?.size) ? a.size : null,
      });
    }
  };
  const fromEmbeds = (list) => {
    for (const e of Array.isArray(list) ? list : []) {
      for (const part of [e?.image, e?.thumbnail]) {
        if (part) add(part.proxy_url || part.url, "embed");
      }
    }
  };
  fromAttachments(m?.attachments);
  fromEmbeds(m?.embeds);
  for (const snap of Array.isArray(m?.message_snapshots) ? m.message_snapshots : []) {
    fromAttachments(snap?.message?.attachments);
    fromEmbeds(snap?.message?.embeds);
  }
  for (const s of Array.isArray(m?.sticker_items) ? m.sticker_items : []) {
    if (s?.id && [1, 2, 4].includes(s.format_type)) add(cdnUrl(`/stickers/${s.id}.png`), "sticker", { filename: s.name ?? null });
  }
  const emojiIds = new Set();
  const emojiText = [m?.content, ...(Array.isArray(m?.message_snapshots) ? m.message_snapshots.map((s) => s?.message?.content) : []),
    ...(Array.isArray(m?.embeds) ? m.embeds.map((e) => e?.description) : [])];
  for (const value of emojiText) {
    for (const match of String(value || "").matchAll(/<(a?):[A-Za-z0-9_~]{1,64}:(\d{5,25})>/g)) {
      emojiIds.add(`${match[2]}:${match[1] ? "gif" : "png"}`);
    }
  }
  for (const r of Array.isArray(m?.reactions) ? m.reactions : []) {
    if (r?.emoji?.id) emojiIds.add(`${r.emoji.id}:${r.emoji.animated ? "gif" : "png"}`);
  }
  for (const key of emojiIds) {
    const [id, ext] = key.split(":");
    add(cdnUrl(`/emojis/${id}.${ext}`), "emoji");
  }
  if (includeAvatars && m?.author?.id && m.author.avatar) add(avatarUrl(m.author.id, m.author.avatar), "avatar");
  return out;
}

/** A CDN URL on the configured CDN (the first cdnHosts entry without a wildcard). */
export function cdnUrl(pathname) {
  const host = config.discord.cdnHosts.find((h) => !h.includes("*")) || "cdn.discordapp.com";
  const scheme = config.discord.cdnAllowHttp ? "http" : "https";
  return `${scheme}://${host}${pathname}`;
}

export function avatarUrl(userId, hash) {
  if (!userId || !hash || !/^(a_)?[0-9a-f]{8,64}$/i.test(String(hash))) return null;
  return cdnUrl(`/avatars/${userId}/${hash}.png`);
}

export function guildIconUrl(guildId, hash) {
  if (!guildId || !hash || !/^(a_)?[0-9a-f]{8,64}$/i.test(String(hash))) return null;
  return cdnUrl(`/icons/${guildId}/${hash}.png`);
}

/** Queue media rows (url_key unique; a re-signed URL refreshes the stored one). Off-allowlist URLs are 'blocked'. */
export async function queueMedia(items, { query = q, preserveExisting = false } = {}) {
  const rows = [];
  const seen = new Set();
  for (const item of items || []) {
    const key = mediaUrlKey(item.url)?.slice(0, 2000);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const blocked = !isAllowedMediaUrl(item.url);
    const tooLarge = !blocked && Number.isFinite(item.declared_size) && item.declared_size > config.media.maxBytes;
    rows.push({
      url_key: key,
      url: String(item.url).slice(0, 4000),
      kind: item.kind,
      message_id: item.message_id,
      channel_id: item.channel_id,
      filename: item.filename ? String(item.filename).slice(0, 300) : null,
      content_type: item.content_type ? String(item.content_type).slice(0, 100) : null,
      declared_size: Number.isFinite(item.declared_size) ? item.declared_size : null,
      status: blocked ? "blocked" : tooLarge ? "too_large" : "pending",
    });
  }
  if (!rows.length) return 0;
  const { rowCount } = await query(
    `INSERT INTO media (url_key, url, kind, message_id, channel_id, filename, content_type, declared_size, status)
       SELECT r.url_key, r.url, r.kind, r.message_id::bigint, r.channel_id::bigint, r.filename, r.content_type,
              r.declared_size, r.status
         FROM json_to_recordset($1::json) AS r(url_key text, url text, kind text, message_id text, channel_id text,
              filename text, content_type text, declared_size bigint, status text)
     ON CONFLICT (url_key) ${preserveExisting ? "DO NOTHING" : `DO UPDATE SET url = EXCLUDED.url,
       message_id = COALESCE(media.message_id, EXCLUDED.message_id), channel_id = COALESCE(media.channel_id, EXCLUDED.channel_id),
       status = CASE WHEN media.status = 'failed' AND media.attempts < 3 THEN 'pending' ELSE media.status END,
       updated_at = now()`}`,
    [JSON.stringify(rows)]
  );
  return rowCount;
}

/**
 * Download pending media (optionally only of the given channels), `concurrency` at a time. `refreshUrl(row)` may
 * return a freshly signed URL for an expired one (404/403 on a signed CDN URL). Returns counts.
 */
/**
 * B6 (review 2026-11-24): `shouldStop()` returns an error once Discord flagged the account / IP (the reader's block):
 * every worker stops at its next file, the remaining rows stay "pending" (a resume downloads them), and the error is
 * thrown after the workers end. A flag answer to an expired-link refresh stops the same way instead of being taken
 * for "no fresh link".
 */
export async function downloadPendingMedia({ jobId, limit = 1000, concurrency = config.media.concurrency, refreshUrl = null,
  retryOnly = false, signal, shouldStop = () => null, onDownload = () => {} }) {
  const { rows } = await q(
    `SELECT m.id, m.url, m.url_key, m.kind, m.filename, r.channel_id::text, r.message_id::text
       FROM export_job_media r JOIN media m USING (url_key)
      WHERE r.job_id = $1 AND (CASE WHEN $3 THEN r.retry_state = 'queued' ELSE m.status = 'pending' END)
      ORDER BY m.id LIMIT $2`,
    [jobId, limit, retryOnly]
  );
  let index = 0;
  let diskChecked = 0;
  let stopError = null;
  const worker = async () => {
    while (index < rows.length) {
      if (signal?.aborted || stopError) return;
      const stop = shouldStop();
      if (stop) {
        stopError = stop;
        return;
      }
      if (index - diskChecked >= 25) {
        diskChecked = index;
        assertFreeSpace();
      }
      const row = rows[index++];
      if (retryOnly) {
        await retryMediaFile(jobId, row, signal, onDownload);
        continue;
      }
      let url = row.url;
      let refreshed = false;
      for (;;) {
        try {
          const result = await downloadToStore(url, { filename: row.filename, signal });
          await q(
            `UPDATE media SET status = 'done', sha256 = $2, ext = $3, stored_bytes = $4,
               content_type = COALESCE(NULLIF($5, ''), content_type), error = NULL, attempts = attempts + 1, updated_at = now()
             WHERE id = $1`,
            [row.id, result.sha256, result.ext, result.bytes, result.contentType]
          );
          onDownload(result.bytes);
          break;
        } catch (error) {
          // A cancel is not a failure: the file stays pending and a resumed job downloads it (review #21).
          if (signal?.aborted || stopError) return;
          const code = error?.code || "network";
          if (!refreshed && refreshUrl && /^http_(403|404|410)$/.test(code) && /[?&]ex=/.test(url)) {
            refreshed = true;
            let fresh = null;
            try {
              fresh = await refreshUrl(row);
            } catch (refreshError) {
              if (!signal?.aborted) stopError ??= refreshError;
              return;
            }
            if (signal?.aborted || stopError) return;
            if (fresh && fresh !== url) {
              url = fresh;
              await q("UPDATE media SET url = $2 WHERE id = $1", [row.id, fresh]);
              continue;
            }
          }
          const status = code === "too_large" ? "too_large" : code === "blocked" ? "blocked" : "failed";
          await q(
            "UPDATE media SET status = $2, error = $3, attempts = attempts + 1, updated_at = now() WHERE id = $1",
            [row.id, status, code]
          );
          if (status === "failed") mlog.warn("download failed", { kind: row.kind, code });
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker().catch((error) => { stopError ??= error; })));
  if (stopError) throw stopError;
  return rows.length;
}

async function retryMediaFile(jobId, row, signal, onDownload) {
  const claimed = await tx(async (client) => {
    const { rowCount } = await client.query(
      "UPDATE export_job_media SET retry_state = 'claimed' WHERE job_id = $1 AND url_key = $2 AND retry_state = 'queued'",
      [jobId, row.url_key]
    );
    if (!rowCount) return null;
    const { rows: [file] } = await client.query(
      `UPDATE media SET attempts = attempts + 1, updated_at = now()
        WHERE id = $1 AND status IN ('failed', 'pending') AND attempts < 3 RETURNING url`, [row.id]
    );
    if (!file) await client.query("UPDATE export_job_media SET retry_state = NULL WHERE job_id = $1 AND url_key = $2", [jobId, row.url_key]);
    return file;
  });
  if (!claimed) return;
  let result;
  let code;
  try {
    result = await downloadToStore(claimed.url, { filename: row.filename, signal });
  } catch (error) {
    if (signal?.aborted) return; // A reserved attempt is reconciled on exit or startup.
    code = error?.code || "network";
  }
  await tx(async (client) => {
    if (result) {
      await client.query(
        `UPDATE media SET status = 'done', sha256 = $2, ext = $3, stored_bytes = $4,
           content_type = COALESCE(NULLIF($5, ''), content_type), error = NULL, updated_at = now() WHERE id = $1`,
        [row.id, result.sha256, result.ext, result.bytes, result.contentType]
      );
    } else {
      const status = code === "too_large" ? "too_large" : code === "blocked" ? "blocked" : "failed";
      await client.query("UPDATE media SET status = $2, error = $3, updated_at = now() WHERE id = $1 AND status <> 'done'", [row.id, status, code]);
      if (status === "failed") mlog.warn("media retry failed", { kind: row.kind, code });
    }
    await client.query("UPDATE export_job_media SET retry_state = NULL WHERE job_id = $1 AND url_key = $2", [jobId, row.url_key]);
  });
  if (result) onDownload(result.bytes);
}
