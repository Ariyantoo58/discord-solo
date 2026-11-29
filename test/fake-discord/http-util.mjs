// HTTP helpers for the fake Discord (test only): Discord-like response headers, JSON / bytes replies, body
// parsing and the request log tests assert on.

import { createHash, randomBytes } from "node:crypto";

const COMMON_HEADERS = Object.freeze({
  via: "1.1 google",
  server: "cloudflare",
  "cf-cache-status": "DYNAMIC",
  "strict-transport-security": "max-age=31536000; includeSubDomains; preload",
  "x-content-type-options": "nosniff",
  "alt-svc": 'h3=":443"; ma=86400',
});

/** Headers every fake Discord response carries (a fresh cf-ray each time). */
export function baseHeaders() {
  return {
    ...COMMON_HEADERS,
    "cf-ray": `${randomBytes(8).toString("hex")}-SIN`,
    date: new Date().toUTCString(),
  };
}

/**
 * Discord's per-route rate limit headers (cosmetic: remaining counts down per bucket and wraps). One per fake, keyed
 * by route template (never by raw path), so the map stays small.
 * @returns {(route: string) => Record<string, string>} route key (e.g. "GET /channels/:id/messages") -> headers
 */
export function createRateLimitHeaders() {
  const hitsByBucket = new Map();
  return (route) => {
    const bucket = createHash("md5").update(route).digest("hex");
    const hits = (hitsByBucket.get(bucket) || 0) + 1;
    hitsByBucket.set(bucket, hits);
    return {
      "x-ratelimit-bucket": bucket,
      "x-ratelimit-limit": "50",
      "x-ratelimit-remaining": String(49 - ((hits - 1) % 50)),
      "x-ratelimit-reset": (Date.now() / 1000 + 1).toFixed(3),
      "x-ratelimit-reset-after": "1.000",
    };
  };
}

/**
 * Send a JSON body.
 * @param {import("node:http").ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string, string>} [headers]
 */
export function sendJson(res, status, body, headers = {}) {
  if (res.headersSent || res.destroyed) return;
  const text = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, {
    ...baseHeaders(),
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "x-envoy-upstream-service-time": String(20 + Math.floor(Math.random() * 60)),
    ...headers,
  });
  res.end(text);
}

/**
 * Send raw bytes with a content type and an exact Content-Length.
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {number} status
 * @param {Buffer|string} body
 * @param {string} contentType
 * @param {Record<string, string>} [headers]
 */
export function sendBytes(req, res, status, body, contentType, headers = {}) {
  if (res.headersSent || res.destroyed) return;
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  res.writeHead(status, {
    ...baseHeaders(),
    "content-type": contentType,
    "content-length": bytes.length,
    ...headers,
  });
  res.end(req.method === "HEAD" ? undefined : bytes);
}

/**
 * Read a JSON request body (max 1 MB). Empty body -> {}.
 * @param {import("node:http").IncomingMessage} req
 * @returns {Promise<any>}
 */
export function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(Object.assign(new Error("body_too_large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error("invalid_json"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

/**
 * A bounded log of every request the fake served (control API calls excluded).
 * @param {number} [max]
 */
export function createRequestLog(max = 20000) {
  let entries = [];
  return {
    /**
     * Record a request; its status is filled in when the response finishes.
     * @param {import("node:http").IncomingMessage} req
     * @param {URL} url
     * @param {string} kind page | api | cdn | gateway | other
     */
    begin(req, url, kind) {
      const entry = {
        ts: Date.now(),
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        kind,
        status: null,
        hasAuthorization: Boolean(req.headers.authorization),
        hasSuperProperties: Boolean(req.headers["x-super-properties"]),
        locale: req.headers["x-discord-locale"] || null,
        timezone: req.headers["x-discord-timezone"] || null,
        authValid: null,
      };
      entries.push(entry);
      // Trim in batches (amortized O(1)): keeps between max and max + 10% entries.
      if (entries.length > max + Math.ceil(max / 10)) entries = entries.slice(entries.length - max);
      return entry;
    },
    /** Entries with ts >= sinceMs. */
    since(sinceMs = 0) {
      return entries.filter((e) => e.ts >= sinceMs);
    },
    get size() {
      return entries.length;
    },
    clear() {
      entries = [];
    },
  };
}

/**
 * Wait `ms`; the timer is unref'd so a pending delay (latencyMs) never keeps the process alive after close().
 * @param {number} ms
 */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());
