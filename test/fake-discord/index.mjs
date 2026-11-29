// Fake Discord for tests: one HTTP server (pages + REST + CDN + control API) with the gateway WebSocket on the same
// port. Never talks to the real Discord. See server.mjs for the CLI and selfcheck.mjs for an end-to-end check.

import { randomBytes } from "node:crypto";
import http from "node:http";
import { createCdn } from "./cdn.mjs";
import { createControl } from "./control.mjs";
import { createGateway } from "./gateway.mjs";
import { createRequestLog, sendJson } from "./http-util.mjs";
import { createPages } from "./pages.mjs";
import { createRest } from "./rest.mjs";
import { World } from "./world.mjs";

export { CREDENTIALS } from "./constants.mjs";

const CDN_PREFIXES = [
  "/attachments/",
  "/avatars/",
  "/icons/",
  "/banners/",
  "/emojis/",
  "/stickers/",
  "/embed/",
  "/external/",
];
const PAGE_PATHS = /^\/($|app$|login|channels\/|assets\/|favicon\.ico$|quest-home|shop|discovery|store|library)/;

const createStats = () => ({
  connectionsTotal: 0,
  identifies: 0,
  resumes: 0,
  resumed: 0,
  readies: 0,
  invalidSessions: 0,
  replayed: 0,
  dispatches: 0,
  op37: {},
  opsReceived: {},
  requestCount: 0,
  rateLimited: 0,
  rateLimitCounter: 0,
  unauthorized: 0,
  logins: 0,
  loginFailures: 0,
  captchaChallenges: 0,
});

const normalizeToken = (raw) => {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === "string") return parsed.trim();
  } catch {
    // not JSON-encoded
  }
  return trimmed.replace(/^"|"$/g, "");
};

/** Only the latest issued token is valid (onIssue lets the gateway end the sockets of older tokens). */
const createAuth = () => ({
  token: null,
  onIssue: null,
  issue() {
    this.token = `fake.${randomBytes(16).toString("hex")}`;
    this.onIssue?.(this.token);
    return this.token;
  },
  revoke() {
    this.token = null;
  },
  isValid(raw) {
    return Boolean(this.token) && normalizeToken(raw) === this.token;
  },
});

/**
 * Start the fake Discord.
 * @param {{port?: number, host?: string, seed?: number, options?: {captcha?: boolean, rateLimitEvery?: number,
 *   attachmentTtlSec?: number, latencyMs?: number, heartbeatIntervalMs?: number, sessionTtlMs?: number,
 *   bootDelayMs?: number, liarBytesPerSec?: number, extraGuilds?: number, baseTime?: number,
 *   publicOrigin?: string, loginLanding?: string|null, landingGateway?: boolean, mfa?: boolean}}} [params]
 *   publicOrigin: the origin clients use (e.g. an outage proxy in front of this server, or a compose service name);
 *     pages, gateway URLs and CDN links then point there. loginLanding: where a finished login goes instead of
 *     redirect_to (Discord on 2026-11-23 landed a real login on /quest-home). landingGateway=false: those landing
 *     pages are plain pages that never open the gateway. mfa: the login asks for a 2FA code (still on /login).
 * @returns {Promise<{origin: string, port: number, world: World, control: object, close: () => Promise<void>,
 *   server: import("node:http").Server}>}
 */
export async function startFakeDiscord({ port = 0, host = "127.0.0.1", seed = 1, options = {} } = {}) {
  const config = {
    captcha: options.captcha !== false,
    rateLimitEvery: Math.max(0, Math.floor(Number(options.rateLimitEvery) || 0)),
    attachmentTtlSec: Math.max(1, Number(options.attachmentTtlSec) || 86400),
    latencyMs: Math.max(0, Number(options.latencyMs) || 0),
    heartbeatIntervalMs: Math.max(1000, Number(options.heartbeatIntervalMs) || 41250),
    sessionTtlMs: Math.max(1000, Number(options.sessionTtlMs) || 180000),
    bootDelayMs: Math.max(0, Number(options.bootDelayMs) || 0),
    liarBytesPerSec: Math.max(1024, Number(options.liarBytesPerSec) || 16 * 1024 * 1024),
    loginLanding: typeof options.loginLanding === "string" && /^\/[a-z0-9@/_-]*$/i.test(options.loginLanding) ? options.loginLanding : null,
    landingGateway: options.landingGateway !== false,
    mfa: options.mfa === true,
    // The app shell keeps a guild cache (localStorage) and sends its versions in IDENTIFY: READY guilds then come in
    // data_mode "partial" (off by default: the web client sent `guild_versions: {}` when this fake was modelled).
    guildCache: options.guildCache === true,
    // Account / IP flag injection for REST reads (control op "restrict"): null = off.
    restrict: null,
    // Partial outage: the gateway refuses sockets while pages / REST answer (control op "gateway-down").
    gatewayDown: false,
  };
  const stats = createStats();
  const resetStats = () => Object.assign(stats, createStats());
  const log = createRequestLog();
  const auth = createAuth();

  const server = http.createServer();
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const actualPort = server.address().port;
  const publicHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const ownOrigin = `http://${publicHost.includes(":") ? `[${publicHost}]` : publicHost}:${actualPort}`;
  const publicOrigin = typeof options.publicOrigin === "string" && /^http:\/\/[a-z0-9.[\]:-]+$/i.test(options.publicOrigin)
    ? options.publicOrigin.replace(/\/+$/, "")
    : null;
  const origin = publicOrigin || ownOrigin;
  const allowedHosts = new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `[::1]:${actualPort}`]);
  if (publicOrigin) allowedHosts.add(new URL(publicOrigin).host);
  const originFor = (req) => (allowedHosts.has(req.headers.host) ? `http://${req.headers.host}` : origin);
  const gatewayUrlFor = (req) => `${originFor(req).replace(/^http/, "ws")}/gateway`;

  const world = new World({ seed, baseTime: options.baseTime, origin, options });
  const openStreams = new Set();
  world.cdn = createCdn({ origin, world, config, openStreams });
  const gateway = createGateway({ world, auth, config, stats, gatewayUrlFor, log });
  auth.onIssue = (token) => gateway.revokeOtherTokens(token);
  const rest = createRest({ world, auth, config, stats, gatewayUrlFor });
  const pages = createPages({ originFor, config });
  const control = createControl({ world, gateway, auth, config, stats, log, resetStats });

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url, origin);
    } catch {
      res.writeHead(400, { "content-length": 0 });
      res.end();
      return;
    }
    const path = url.pathname;
    if (path.startsWith("/_fake/control/")) {
      await control.handleHttp(req, res, url);
      return;
    }
    let kind = "other";
    if (path === "/api" || path.startsWith("/api/")) kind = "api";
    else if (CDN_PREFIXES.some((p) => path.startsWith(p))) kind = "cdn";
    else if (PAGE_PATHS.test(path)) kind = "page";
    const entry = log.begin(req, url, kind);
    const started = Date.now();
    const finish = () => {
      if (entry.status === null) entry.status = res.statusCode;
      entry.durationMs = Date.now() - started;
    };
    res.on("finish", finish);
    res.on("close", finish);
    if (kind === "api" && (await rest.handle(req, res, url, entry))) return;
    if (kind === "cdn" && world.cdn.handle(req, res, url)) return;
    if (pages.handle(req, res, url)) return;
    sendJson(res, 404, { message: "404: Not Found", code: 0 });
  }

  server.on("request", (req, res) => {
    handleRequest(req, res).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { message: String(error?.message || error), code: 0 });
      else res.destroy();
    });
  });
  server.on("upgrade", (req, socket, head) => {
    if (!gateway.handleUpgrade(req, socket, head)) socket.destroy();
  });

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    gateway.closeAll();
    for (const res of openStreams) res.destroy();
    openStreams.clear();
    const done = new Promise((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    for (const socket of sockets) socket.destroy();
    await done;
  }

  // origin = what clients use (publicOrigin when set); directOrigin = this server itself (control calls during an
  // outage of a proxy in front of it).
  return { origin, directOrigin: ownOrigin, port: actualPort, world, control, close, server };
}
