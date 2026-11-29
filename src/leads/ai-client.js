// The AI call for THE lead filter. Default = the office gateway (claude-servers), the same client path as the scraper
// (discord-servers @ 6fb48947, src/services/ai/ai-client.js callModelAI :617-680): POST <AI_BASE_URL>/api/v1/chat/
// completions, header x-api-key, reply wrapped {success, data}. Settings slot: the owner's own OpenAI-compatible key
// (POST <baseUrl>/chat/completions, Bearer), stored AES-256-GCM-encrypted with SOLO_SECRET_KEY, never sent back.
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import config from "../config.js";
import { q } from "../db/pool.js";

const AI_SETTING_KEY = "ai";

export class AiError extends Error {
  constructor(message, status = null) {
    super(message);
    this.status = status;
  }
}

function secretKey() {
  const hex = config.secretKey;
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
  return Buffer.from(hex, "hex");
}

export function encryptSecret(plain) {
  const key = secretKey();
  if (!key) throw Object.assign(new Error("secret_key_missing"), { status: 400, code: "secret_key_missing" });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return `v1.${iv.toString("base64")}.${cipher.getAuthTag().toString("base64")}.${enc.toString("base64")}`;
}

export function decryptSecret(blob) {
  const key = secretKey();
  if (!key || typeof blob !== "string") return null;
  const [v, iv, tag, enc] = blob.split(".");
  if (v !== "v1" || !iv || !tag || !enc) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(enc, "base64")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export async function getAiSettings() {
  const { rows } = await q("SELECT value FROM setting WHERE key = $1", [AI_SETTING_KEY]);
  const value = rows[0]?.value || {};
  return { mode: value.mode === "own" ? "own" : "office", own: value.own || null };
}

/** What the UI may see (no key). live=false (the status poll): the last known reachability, no network call. */
export async function describeAi({ live = false } = {}) {
  const s = await getAiSettings();
  let officeHost = null;
  try {
    officeHost = config.ai.baseUrl ? new URL(config.ai.baseUrl).host : null;
  } catch {
    officeHost = null;
  }
  const ownKey = s.own?.keyEnc ? decryptSecret(s.own.keyEnc) : null;
  const configured = Boolean(config.ai.baseUrl && config.ai.apiKey);
  return {
    mode: s.mode,
    office: {
      configured,
      host: config.ai.socketPath ? "jala gateway (SSH tunnel)" : officeHost,
      reachable: configured ? (live ? await aiReachable() : lastReachability()) : false,
    },
    own: s.own
      ? { configured: Boolean(ownKey), baseUrl: s.own.baseUrl || null, model: s.own.model || null, keyLast4: ownKey ? ownKey.slice(-4) : null }
      : { configured: false },
    secretKeyConfigured: Boolean(secretKey()),
  };
}

export async function saveAiSettings({ mode, own }) {
  const current = await getAiSettings();
  const next = { mode: mode === "own" ? "own" : "office", own: current.own || null };
  if (own) {
    const baseUrl = String(own.baseUrl || "").trim().replace(/\/+$/, "");
    if (baseUrl) {
      const u = new URL(baseUrl);
      if (u.protocol !== "https:" && !config.testMode) throw Object.assign(new Error("own_base_url_must_be_https"), { status: 400, code: "own_base_url_must_be_https" });
    }
    const originOf = (u) => {
      try {
        return u ? new URL(u).origin : null;
      } catch {
        return null;
      }
    };
    // A stored key never follows a new host: changing the base URL's origin drops it unless a key is given now.
    const sameOrigin = originOf(baseUrl) === originOf(current.own?.baseUrl);
    next.own = {
      baseUrl: baseUrl || null,
      model: String(own.model || "").trim().slice(0, 100) || null,
      keyEnc: own.apiKey ? encryptSecret(String(own.apiKey).trim()) : sameOrigin ? current.own?.keyEnc || null : null,
    };
    if (own.clearKey) next.own.keyEnc = null;
  }
  await q(
    `INSERT INTO setting (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [AI_SETTING_KEY, JSON.stringify(next)]
  );
  return describeAi();
}

/**
 * One request to the office gateway: over the SSH tunnel's unix socket when AI_SOCKET_PATH is set, else to
 * AI_BASE_URL. Resolves { status, json } (json null when the body is not JSON).
 */
function officeRequest(method, path, { body = null, headers = {}, signal, timeoutMs = config.ai.timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const base = new URL(`${config.ai.baseUrl}${path}`);
    const lib = base.protocol === "https:" ? https : http;
    const options = {
      method,
      path: `${base.pathname}${base.search}`,
      headers: {
        ...(body !== null ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}),
        ...headers,
      },
      signal,
      timeout: timeoutMs,
    };
    if (config.ai.socketPath) options.socketPath = config.ai.socketPath;
    else {
      options.hostname = base.hostname;
      options.port = base.port || undefined;
    }
    const req = lib.request(options, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > 20 * 1024 * 1024) {
          req.destroy(new Error("response_too_large"));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode || 0, json });
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

let reach = { at: 0, ok: false };

/** The last /health answer (null = never asked yet). The status poll uses this: no extra ping of the shared gateway. */
export function lastReachability() {
  return reach.at ? reach.ok : null;
}
/**
 * Can the office gateway be reached right now (its unauthenticated /health)? Cached 30 s. Lets the lead queue wait
 * while the tunnel is down instead of burning retries.
 */
export async function aiReachable({ now = Date.now() } = {}) {
  const s = await getAiSettings();
  if (s.mode === "own") return true;
  if (!config.ai.baseUrl || !config.ai.apiKey) return false;
  if (now - reach.at < 30_000) return reach.ok;
  let ok = false;
  try {
    const res = await officeRequest("GET", "/health", { timeoutMs: 5000 });
    ok = res.status === 200 && res.json?.success === true;
  } catch {
    ok = false;
  }
  reach = { at: now, ok };
  return ok;
}

/** Is any AI path usable right now? */
export async function aiAvailable() {
  const s = await getAiSettings();
  if (s.mode === "own") return Boolean(s.own?.baseUrl && s.own?.keyEnc && decryptSecret(s.own.keyEnc));
  return Boolean(config.ai.baseUrl && config.ai.apiKey);
}

/**
 * One chat completion. Resolves the completion object ({model, choices, usage}); throws AiError with .status.
 * `payload` = OpenAI-shaped {messages, response_format, reasoning_effort?, model?, temperature?}.
 */
export async function chatCompletion(payload, { signal, timeoutMs = config.ai.timeoutMs } = {}) {
  const s = await getAiSettings();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  try {
    if (s.mode === "own") {
      const key = s.own?.keyEnc ? decryptSecret(s.own.keyEnc) : null;
      if (!s.own?.baseUrl || !key) throw new AiError("ai_not_configured", 503);
      const body = { ...payload, model: payload.model || s.own.model || undefined };
      const res = await fetch(`${s.own.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new AiError(data?.error?.message || `AI service error (${res.status})`, res.status);
      return data;
    }
    if (!config.ai.baseUrl || !config.ai.apiKey) throw new AiError("ai_not_configured", 503);
    const res = await officeRequest("POST", "/api/v1/chat/completions", {
      body: JSON.stringify(payload),
      headers: { "x-api-key": config.ai.apiKey },
      signal: controller.signal,
    });
    const data = res.json;
    if (res.status === 401) throw new AiError("AI service authentication failed", 401);
    if (res.status === 504) throw new AiError("AI service timeout", 504);
    if (!data?.success) throw new AiError(data?.error?.message || `AI service error (${res.status})`, res.status >= 500 ? 502 : res.status);
    return data.data;
  } catch (error) {
    if (error instanceof AiError) throw error;
    if (controller.signal.aborted) throw new AiError("timed out", 504);
    throw new AiError(error?.message || "transport", null);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
