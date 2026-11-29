import { AuthError, peekSession, resolveSession } from "../auth/auth-service.js";
import config from "../config.js";
import log from "../log.js";

/** Parse the Cookie header (no dependency). */
export function parseCookies(header) {
  const out = {};
  if (typeof header !== "string") return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const name = part.slice(0, i).trim();
    let value = part.slice(i + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

export function sessionCookie(token, expiresAt) {
  const parts = [
    `${config.auth.cookieName}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Expires=${new Date(expiresAt).toUTCString()}`,
  ];
  if (config.auth.cookieSecure) parts.push("Secure");
  return parts.join("; ");
}

export function clearedSessionCookie() {
  const parts = [`${config.auth.cookieName}=`, "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=0"];
  if (config.auth.cookieSecure) parts.push("Secure");
  return parts.join("; ");
}

export function clientIp(req) {
  // No proxy trust by default: the socket address is the client. (Behind a reverse proxy set app "trust proxy".)
  return req.ip || req.socket?.remoteAddress || "unknown";
}

/** True when an Origin header is absent (same-origin GET/navigation) or one of ours. */
export function originAllowed(origin) {
  if (!origin) return true;
  return config.publicOrigins.includes(String(origin).replace(/\/+$/, ""));
}

/** The host:port part of every allowed origin (what the browser puts in the Host header). */
export function allowedHosts(origins = config.publicOrigins) {
  const hosts = new Set();
  for (const o of origins) {
    try {
      hosts.add(new URL(o).host.toLowerCase());
    } catch {
      // not a URL: ignored
    }
  }
  return hosts;
}

/** B5: is the Host the browser used one of ours? (Opened via another port, the LAN IP or a name = no.) */
export function hostAllowed(host, origins = config.publicOrigins) {
  if (!host || typeof host !== "string") return false;
  return allowedHosts(origins).has(host.trim().toLowerCase());
}

const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * B5: how to open the app, for people who reached it the wrong way. The app only answers on its own address (it holds
 * a Discord session; no new door is opened for it): in a browser on the Dell itself, or from another computer through
 * an SSH tunnel with the SAME port on both ends (the port is part of the address the app checks).
 */
export function accessHelp(origins = config.publicOrigins) {
  const first = origins[0] || "http://127.0.0.1:18610";
  let port = "18610";
  try {
    port = new URL(first).port || (first.startsWith("https:") ? "443" : "80");
  } catch {
    // default
  }
  return {
    allowedOrigins: [...origins],
    open: first,
    tunnel: `ssh -N -L ${port}:127.0.0.1:${port} <dell>`,
    tunnelOpen: `http://localhost:${port}`,
  };
}

export function accessHelpText(origins = config.publicOrigins) {
  const h = accessHelp(origins);
  return `Buka ${h.open} di browser Dell, atau dari komputer lain lewat SSH tunnel: ${h.tunnel} lalu buka ${h.tunnelOpen} (port harus sama di kedua sisi).`;
}

/** The page shown when the app is opened at an address it does not answer on (B5). Self-contained, no script. */
export function accessPage(host, origins = config.publicOrigins) {
  const h = accessHelp(origins);
  const list = h.allowedOrigins.map((o) => `<li><code>${escapeHtml(o)}</code></li>`).join("");
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Discord Solo: buka lewat alamat yang benar</title>
<style>
  body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background: #f4f5f7; color: #1d1f23; }
  main { max-width: 640px; margin: 8vh auto; padding: 24px; background: #fff; border-radius: 10px; box-shadow: 0 1px 4px rgba(0,0,0,.08); }
  h1 { font-size: 22px; margin: 0 0 12px; }
  code, pre { font: 14px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: #eef0f3; border-radius: 4px; }
  code { padding: 1px 5px; }
  pre { padding: 10px 12px; white-space: pre-wrap; word-break: break-all; }
  .muted { color: #5b6270; font-size: 14px; }
  @media (prefers-color-scheme: dark) {
    body { background: #17181b; color: #e6e7ea; } main { background: #222428; box-shadow: none; }
    code, pre { background: #2d3036; } .muted { color: #a3a9b4; }
  }
</style>
</head>
<body>
<main data-testid="access-help">
  <h1>Alamat ini tidak dipakai Discord Solo</h1>
  <p>Kamu membuka app lewat <code>${escapeHtml(host || "(tanpa host)")}</code>. Demi keamanan (app ini memegang sesi Discord), app hanya melayani alamatnya sendiri:</p>
  <ul>${list}</ul>
  <p><strong>Di Dell:</strong> buka <a href="${escapeHtml(h.open)}">${escapeHtml(h.open)}</a> di browser Dell.</p>
  <p><strong>Dari Mac / komputer lain:</strong> buat SSH tunnel dengan port yang <em>sama</em> di kedua sisi, lalu buka <code>${escapeHtml(h.tunnelOpen)}</code>:</p>
  <pre>${escapeHtml(h.tunnel)}</pre>
  <p class="muted">Ganti &lt;dell&gt; dengan alamat SSH Dell. Port lain (misalnya -L 9000:127.0.0.1:18610) tidak bisa dipakai: port ikut dicek. Tidak ada akses lewat LAN atau internet.</p>
</main>
</body>
</html>
`;
}

/**
 * B5: answer every request that did not come through one of our own addresses with the access help instead of the
 * app (a page for a browser, JSON for /api). Also keeps DNS-rebinding pages away from the API.
 */
export function hostGuard(req, res, next) {
  if (hostAllowed(req.headers.host)) return next();
  const help = accessHelp();
  if (req.path.startsWith("/api/") || req.path === "/api") {
    return res.status(403).json({ error: "origin_not_allowed", ...help, message: accessHelpText() });
  }
  res.status(403);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  return res.send(req.method === "HEAD" ? "" : accessPage(req.headers.host));
}

/** Security headers on every response. */
export function securityHeaders(_req, res, next) {
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      "connect-src 'self'",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; ")
  );
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  next();
}

/**
 * CSRF: every state-changing request must carry `X-Solo: 1` (a custom header cannot be sent cross-origin without a
 * CORS preflight, and CORS is never enabled) and, when the browser sends one, an Origin of ours.
 */
export function csrfGuard(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  // B5: a wrong Origin gets the access help (which address to open), not a bare refusal.
  if (!originAllowed(req.get("origin"))) {
    return res.status(403).json({ error: "origin_not_allowed", ...accessHelp(), message: accessHelpText() });
  }
  if (req.get("x-solo") !== "1") return res.status(403).json({ error: "csrf_rejected" });
  return next();
}

/** Loads req.session from the cookie; 401 when missing / expired. */
export async function requireAuth(req, res, next) {
  try {
    const token = parseCookies(req.headers.cookie)[config.auth.cookieName];
    // A background refresh (X-Solo-Bg: 1, sent by the UI for timer / push-driven reloads) is checked but does not
    // count as activity: only the owner's own actions extend the idle timeout.
    const background = req.get("x-solo-bg") === "1";
    const session = token ? await (background ? peekSession(token) : resolveSession(token)) : null;
    if (!session) {
      if (token) res.setHeader("Set-Cookie", clearedSessionCookie());
      return res.status(401).json({ error: "unauthenticated" });
    }
    req.session = session;
    req.sessionToken = token;
    return next();
  } catch (error) {
    return next(error);
  }
}

export const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export class HttpError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** Error middleware: known errors become {error: code}; anything else is a logged 500 with no detail. */
// biome-ignore lint/correctness/noUnusedFunctionParameters: express needs the 4-arg signature
export function errorHandler(err, req, res, next) {
  if (err instanceof AuthError || err instanceof HttpError) {
    if (err.retryAfterSec) res.setHeader("Retry-After", String(err.retryAfterSec));
    return res.status(err.status).json({ error: err.code, ...(err.problems ? { problems: err.problems } : {}), ...(err.extra || {}) });
  }
  if (err?.type === "entity.too.large") return res.status(413).json({ error: "payload_too_large" });
  if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "invalid_json" });
  log.error("[http] unhandled", { method: req.method, path: req.path, error: err });
  return res.status(500).json({ error: "internal_error" });
}
