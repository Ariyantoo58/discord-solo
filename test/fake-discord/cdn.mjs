// The fake Discord CDN (test only), on the same host and port as everything else:
//   /attachments/<channelId>/<attachmentId>/<filename>?ex=<hex expiry>&is=<hex issued>&hm=<hex hmac>&
//   /attachments/redirect/...   302 to http://127.0.0.1:18611/ (SSRF probe)
//   /attachments/liar/...       declares a small size in the message, streams ~60 MB of zeros (size-cap probe)
//   /avatars/, /icons/, /emojis/, /stickers/, /embed/avatars/, /external/   small deterministic images
// Attachment URLs are signed with HMAC-SHA256 and minted when a message is served, so a re-read gives a fresh URL.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cdnImage, CONTENT_TYPES } from "./media.mjs";
import { sendBytes } from "./http-util.mjs";

const LIAR_TOTAL_BYTES = 60 * 1024 * 1024;
const LIAR_CHUNK = Buffer.alloc(64 * 1024);
const REDIRECT_TARGET = "http://127.0.0.1:18611/";
const IMAGE_EXT = /^(png|jpe?g|gif|webp)$/i;

const imageKind = (ext) => {
  const e = String(ext || "").toLowerCase();
  if (e === "gif") return "gif";
  if (e === "jpg" || e === "jpeg") return "jpg";
  if (e === "webp") return "webp";
  return "png";
};

/**
 * Create the CDN: URL signing for attachments plus the request handler.
 * @param {{origin: string, world: import("./world.mjs").World,
 *   config: {attachmentTtlSec: number, liarBytesPerSec?: number}, secret?: Buffer,
 *   openStreams?: Set<import("node:http").ServerResponse>}} params
 */
export function createCdn({ origin, world, config, secret = randomBytes(32), openStreams = new Set() }) {
  const sign = (path, ex, is) => createHmac("sha256", secret).update(`${path}|${ex}|${is}`).digest("hex");

  /**
   * Fresh signed URLs for one attachment descriptor.
   * @param {object} desc
   * @returns {{url: string, proxy_url: string}}
   */
  function attachmentUrls(desc) {
    if (desc.mode === "external") return { url: desc.externalUrl, proxy_url: desc.externalUrl };
    const nowSec = Math.floor(Date.now() / 1000);
    const ttl = Math.max(1, Number(config.attachmentTtlSec) || 86400);
    const ex = (nowSec + ttl).toString(16);
    const is = nowSec.toString(16);
    const prefix = desc.mode === "liar" ? "liar/" : desc.mode === "redirect" ? "redirect/" : "";
    const canonical = `${prefix}${desc.channelId}/${desc.id}/${desc.filename}`;
    const path = `/attachments/${prefix}${desc.channelId}/${desc.id}/${encodeURIComponent(desc.filename)}`;
    const url = `${origin}${path}?ex=${ex}&is=${is}&hm=${sign(canonical, ex, is)}&`;
    return { url, proxy_url: url };
  }

  /**
   * Check an attachment request's signature and expiry.
   * @returns {"ok"|"bad_signature"|"expired"|"missing"}
   */
  function verify(canonical, params) {
    const ex = params.get("ex");
    const is = params.get("is");
    const hm = params.get("hm");
    if (!ex || !is || !hm || !/^[0-9a-f]{1,16}$/.test(ex) || !/^[0-9a-f]{1,16}$/.test(is)) return "missing";
    const expected = Buffer.from(sign(canonical, ex, is), "hex");
    const given = /^[0-9a-f]{64}$/.test(hm) ? Buffer.from(hm, "hex") : Buffer.alloc(0);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return "bad_signature";
    if (Number.parseInt(ex, 16) * 1000 <= Date.now()) return "expired";
    return "ok";
  }

  const notFound = (req, res) =>
    sendBytes(req, res, 404, "This content is no longer available.", "text/plain; charset=utf-8");

  const cacheHeaders = { "cache-control": "public, max-age=31536000", "access-control-allow-origin": "*" };

  function streamLiar(req, res) {
    res.writeHead(200, { "content-type": CONTENT_TYPES.bin, "cache-control": "no-store" });
    if (req.method === "HEAD") return res.end();
    openStreams.add(res);
    let sent = 0;
    let stopped = false;
    let timer = null;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      openStreams.delete(res);
    };
    res.on("close", stop);
    // config.liarBytesPerSec (default 16 MiB/s, ~4 s for 60 MB): slow enough not to hog the CPU, fast enough to blow
    // past any small size cap; set it low (e.g. 65536) to test a download timeout instead.
    const rate = Math.max(1024, Number(config.liarBytesPerSec) || 16 * 1024 * 1024);
    const chunkBytes = Math.min(LIAR_CHUNK.length, Math.max(1024, Math.floor(rate / 4)));
    const chunk = LIAR_CHUNK.subarray(0, chunkBytes);
    const delayMs = Math.max(1, Math.round((chunk.length / rate) * 1000));
    const pump = () => {
      if (stopped || res.destroyed) return stop();
      if (sent >= LIAR_TOTAL_BYTES) {
        stop();
        return res.end();
      }
      sent += chunk.length;
      const more = res.write(chunk);
      if (more) timer = setTimeout(pump, delayMs);
      else
        res.once("drain", () => {
          if (!stopped) timer = setTimeout(pump, delayMs);
        });
    };
    pump();
  }

  /**
   * Serve a CDN path. Returns false when the path is not a CDN path.
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:http").ServerResponse} res
   * @param {URL} url
   * @returns {boolean}
   */
  function handle(req, res, url) {
    const path = url.pathname;
    const parts = path.split("/").filter(Boolean);
    if (parts[0] === "attachments") {
      if (parts[1] === "redirect") {
        res.writeHead(302, { location: REDIRECT_TARGET, "content-length": 0 });
        res.end();
        return true;
      }
      if (parts[1] === "liar") {
        streamLiar(req, res);
        return true;
      }
      if (parts.length !== 4 || !/^\d+$/.test(parts[1]) || !/^\d+$/.test(parts[2])) {
        notFound(req, res);
        return true;
      }
      let filename;
      try {
        filename = decodeURIComponent(parts[3]);
      } catch {
        notFound(req, res);
        return true;
      }
      const desc = world.attachment(parts[2]);
      if (!desc || desc.mode !== "cdn" || desc.channelId !== parts[1] || desc.filename !== filename) {
        notFound(req, res);
        return true;
      }
      if (verify(`${desc.channelId}/${desc.id}/${desc.filename}`, url.searchParams) !== "ok") {
        notFound(req, res);
        return true;
      }
      sendBytes(req, res, 200, desc.bytes, desc.contentType, cacheHeaders);
      return true;
    }
    const image = (key, ext, seed) => {
      if (!IMAGE_EXT.test(ext || "")) return notFound(req, res);
      const kind = imageKind(ext);
      const size = Math.max(16, Math.min(512, Number(url.searchParams.get("size")) || 32));
      const bytes = cdnImage(key, kind, seed, kind === "jpg" ? 32 : size);
      return sendBytes(req, res, 200, bytes, CONTENT_TYPES[kind], cacheHeaders);
    };
    const file = (name) => {
      const dot = name.lastIndexOf(".");
      return dot > 0 ? [name.slice(0, dot), name.slice(dot + 1)] : [name, ""];
    };
    if ((parts[0] === "avatars" || parts[0] === "icons" || parts[0] === "banners") && parts.length === 3) {
      const [hash, ext] = file(parts[2]);
      image(path, ext, `${parts[1]}/${hash}`);
      return true;
    }
    if ((parts[0] === "emojis" || parts[0] === "stickers") && parts.length === 2) {
      const [id, ext] = file(parts[1]);
      image(path, ext, id);
      return true;
    }
    if (parts[0] === "embed" && parts[1] === "avatars" && parts.length === 3) {
      const [n, ext] = file(parts[2]);
      image(path, ext, `default-${n}`);
      return true;
    }
    if (parts[0] === "external" && parts.length >= 2) {
      const last = parts[parts.length - 1];
      const ext = last.includes(".") ? last.split(".").pop() : "png";
      image(path, IMAGE_EXT.test(ext) ? ext : "png", path);
      return true;
    }
    return false;
  }

  return { attachmentUrls, verify, handle };
}
