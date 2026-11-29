// The fake Discord REST API (test only): /api/v9 and /api/v10 (and unversioned /api), Discord's JSON shapes,
// paging semantics, error bodies and rate limit headers. Every route but the login needs `Authorization: <token>`.

import { randomBytes } from "node:crypto";
import { CH, CREDENTIALS } from "./constants.mjs";
import { createRateLimitHeaders, readJsonBody, sendJson, sleep } from "./http-util.mjs";
import { isSnowflake } from "./snowflake.mjs";
import { ERRORS, WorldError } from "./world.mjs";

const MESSAGE_LIST_TYPES = new Set([
  CH.TEXT,
  CH.DM,
  CH.VOICE,
  CH.GROUP_DM,
  CH.NEWS,
  CH.NEWS_THREAD,
  CH.PUBLIC_THREAD,
  CH.PRIVATE_THREAD,
]);
const THREAD_SEARCH_TYPES = new Set([CH.TEXT, CH.NEWS, CH.FORUM]);

const formErrorBody = (field, code, message) => ({
  message: "Invalid Form Body",
  code: 50035,
  errors: { [field]: { _errors: [{ code, message }] } },
});
const formError = (field, code, message) => new WorldError(400, formErrorBody(field, code, message));

/** Parse an integer query parameter the way Discord validates it. */
function intParam(params, name, { def, min, max }) {
  const raw = params.get(name);
  if (raw === null || raw === "") return def;
  if (!/^-?\d+$/.test(raw)) throw formError(name, "NUMBER_TYPE_COERCE", `Value "${raw}" is not int.`);
  const value = Number(raw);
  if (value < min) throw formError(name, "NUMBER_TYPE_MIN", `int value should be greater than or equal to ${min}.`);
  if (value > max) throw formError(name, "NUMBER_TYPE_MAX", `int value should be less than or equal to ${max}.`);
  return value;
}

/** Parse a snowflake cursor (before / after / around). */
function snowflakeParam(params, name) {
  const raw = params.get(name);
  if (raw === null || raw === "") return undefined;
  if (!isSnowflake(raw)) throw formError(name, "NUMBER_TYPE_COERCE", `Value "${raw}" is not snowflake.`);
  return raw;
}

/** Parse a choice query parameter. */
function choiceParam(params, name, choices, def) {
  const raw = params.get(name);
  if (raw === null || raw === "") return def;
  if (!choices.includes(raw)) {
    throw formError(name, "BASE_TYPE_CHOICES", `Value must be one of {${choices.map((c) => `'${c}'`).join(", ")}}.`);
  }
  return raw;
}

/**
 * Create the REST handler.
 * @param {{world: import("./world.mjs").World, auth: object, config: object, stats: object,
 *   gatewayUrlFor: (req: import("node:http").IncomingMessage) => string}} params
 */
const MFA_CODE = "123456";

export function createRest({ world, auth, config, stats, gatewayUrlFor }) {
  const rateLimitHeaders = createRateLimitHeaders();
  const mfaTickets = new Map();
  const self = () => world.ids.me;
  const guildOr404 = (id) => {
    const guild = world.getGuild(id);
    if (!guild) throw ERRORS.unknownGuild();
    return guild;
  };

  async function login(ctx) {
    const body = await readJsonBody(ctx.req).catch(() => null);
    if (!body || typeof body !== "object") {
      return [400, formErrorBody("login", "BASE_TYPE_REQUIRED", "This field is required")];
    }
    const loginMatches = String(body.login ?? "").trim().toLowerCase() === CREDENTIALS.email;
    if (!loginMatches || body.password !== CREDENTIALS.password) {
      stats.loginFailures += 1;
      return [
        400,
        {
          code: 50035,
          errors: { login: { _errors: [{ code: "INVALID_LOGIN", message: "Login or password is invalid." }] } },
          message: "Invalid Form Body",
        },
      ];
    }
    if (config.captcha && body.captcha_key !== "fake-solved") {
      stats.captchaChallenges += 1;
      return [
        400,
        {
          captcha_key: [body.captcha_key ? "invalid-response" : "captcha-required"],
          captcha_sitekey: "fake-sitekey",
          captcha_service: "hcaptcha",
        },
      ];
    }
    if (config.mfa) {
      // Two-factor account: no token yet, a ticket for /auth/mfa/totp (Discord's shape).
      const ticket = `mfa.${randomBytes(12).toString("hex")}`;
      mfaTickets.set(ticket, Date.now());
      stats.mfaChallenges = (stats.mfaChallenges || 0) + 1;
      return [200, { user_id: self(), mfa: true, sms: false, ticket, backup: true, totp: true, webauthn: null }];
    }
    const token = auth.issue();
    stats.logins += 1;
    return [200, { user_id: self(), token, user_settings: { locale: "en-US", theme: "dark" } }];
  }

  async function mfaTotp(ctx) {
    const body = await readJsonBody(ctx.req).catch(() => null);
    const issued = mfaTickets.get(String(body?.ticket || ""));
    if (!issued || Date.now() - issued > 5 * 60_000) return [401, { message: "Invalid two-factor auth ticket", code: 60006 }];
    if (String(body?.code || "") !== MFA_CODE) return [400, { message: "Invalid two-factor code", code: 60008 }];
    mfaTickets.delete(String(body.ticket));
    const token = auth.issue();
    stats.logins += 1;
    return [200, { token, user_settings: { locale: "en-US", theme: "dark" } }];
  }

  /**
   * Account / IP flag injection (control op "restrict"): after `after` more matching requests, every matching
   * request gets the flag answer. Modes: 40001 / 40002 / 40003 (JSON code, status 403 unless `status`), html403
   * (a Cloudflare-style HTML block page), captcha (400 captcha-required), forbidden (403 50001 on every read), html429
   * (a Cloudflare-style HTML 429). match: "reads" = messages + thread search (default), "all" = every authed route.
   */
  function restrictedAnswer(path, url) {
    const r = config.restrict;
    if (!r) return null;
    const isRead = /^\/channels\/\d+\/(messages|threads\/search)$/.test(path);
    // "refresh" = only the one-message reads that renew an expired attachment link (?around=)
    if (r.match === "refresh" && !(isRead && url?.searchParams?.has("around"))) return null;
    if (r.match !== "all" && !isRead) return null;
    if (r.passed < r.after) {
      r.passed += 1;
      return null;
    }
    r.hits += 1;
    stats.restricted = (stats.restricted || 0) + 1;
    const html = (title) => `<!DOCTYPE html><html><head><title>${title}</title></head><body><h1>${title}</h1><p>Cloudflare Ray ID: fake</p></body></html>`;
    switch (r.mode) {
      case "40001":
        return { status: r.status || 401, json: { message: "401: Unauthorized", code: 40001 } };
      case "40002":
        return { status: r.status || 403, json: { message: "You need to verify your account in order to perform this action.", code: 40002 } };
      case "40003":
        return { status: r.status || 403, json: { message: "You are opening direct messages too fast.", code: 40003 } };
      case "captcha":
        return { status: 400, json: { captcha_key: ["captcha-required"], captcha_sitekey: "fake-sitekey", captcha_service: "hcaptcha", captcha_rqdata: "fake", captcha_rqtoken: "fake" } };
      case "forbidden":
        return { status: 403, json: { message: "Missing Access", code: 50001 } };
      case "html429":
        return { status: 429, html: html("Error 1015: You are being rate limited") };
      default:
        return { status: 403, html: html("Attention Required! | Cloudflare (Sorry, you have been blocked)") };
    }
  }

  function listMessages(ctx, channelId) {
    const channel = world.readableChannel(channelId);
    if (!MESSAGE_LIST_TYPES.has(channel.type)) throw ERRORS.wrongChannelType();
    const params = ctx.url.searchParams;
    const limit = intParam(params, "limit", { def: 50, min: 1, max: 100 });
    const around = snowflakeParam(params, "around");
    const before = around === undefined ? snowflakeParam(params, "before") : undefined;
    const after = around === undefined && before === undefined ? snowflakeParam(params, "after") : undefined;
    return world.listMessages(channel, { limit, around, before, after }).map((m) => world.serializeMessage(m));
  }

  function searchThreads(ctx, channelId) {
    const channel = world.readableChannel(channelId);
    if (!THREAD_SEARCH_TYPES.has(channel.type)) throw ERRORS.wrongChannelType();
    const params = ctx.url.searchParams;
    const archivedRaw = choiceParam(params, "archived", ["true", "false"], null);
    const tags = params.getAll("tag").flatMap((t) => t.split(",")).filter(Boolean);
    return world.searchThreads(channel, {
      archived: archivedRaw === null ? undefined : archivedRaw === "true",
      sortBy: choiceParam(params, "sort_by", ["last_message_time", "creation_time", "relevance"], "last_message_time"),
      sortOrder: choiceParam(params, "sort_order", ["desc", "asc"], "desc"),
      limit: intParam(params, "limit", { def: 25, min: 1, max: 25 }),
      offset: intParam(params, "offset", { def: 0, min: 0, max: 9975 }),
      tagIds: tags,
    });
  }

  const withCounts = (ctx) => ctx.url.searchParams.get("with_counts") === "true";

  /** [method, path regex, handler(ctx, ...captures) -> body | [status, body], options] */
  const routes = [
    ["POST", /^\/auth\/login$/, login, { auth: false, rateLimit: false }],
    ["POST", /^\/auth\/mfa\/totp$/, mfaTotp, { auth: false, rateLimit: false }],
    ["GET", /^\/gateway$/, (ctx) => ({ url: gatewayUrlFor(ctx.req) }), { auth: false }],
    ["GET", /^\/users\/@me$/, () => world.serializeSelf()],
    [
      "GET",
      /^\/users\/@me\/channels$/,
      () => world.privateChannels().map((c) => world.serializePrivateChannel(c, { rest: true })),
    ],
    ["GET", /^\/users\/@me\/relationships$/, () => world.restRelationships()],
    ["GET", /^\/users\/@me\/guilds$/, (ctx) => world.restGuilds({ withCounts: withCounts(ctx) })],
    [
      "GET",
      /^\/users\/@me\/guilds\/([^/]+)\/member$/,
      (_ctx, guildId) => {
        const guild = guildOr404(guildId);
        return { ...world.memberOf(guild, self()), user: world.serializeUser(world.me) };
      },
    ],
    [
      "GET",
      /^\/guilds\/([^/]+)$/,
      (ctx, guildId) => world.restGuild(guildOr404(guildId), { withCounts: withCounts(ctx) }),
    ],
    [
      "GET",
      /^\/guilds\/([^/]+)\/channels$/,
      (_ctx, guildId) =>
        guildOr404(guildId)
          .channelIds.map((id) => world.getChannel(id))
          .filter(Boolean)
          .map((c) => world.serializeGuildChannel(c)),
    ],
    ["GET", /^\/guilds\/([^/]+)\/roles$/, (_ctx, guildId) => world.serializeRoles(guildOr404(guildId))],
    ["GET", /^\/guilds\/([^/]+)\/threads\/active$/, (_ctx, guildId) => world.activeThreads(guildOr404(guildId))],
    ["GET", /^\/channels\/([^/]+)$/, (_ctx, channelId) => world.serializeChannel(world.readableChannel(channelId))],
    [
      "GET",
      /^\/channels\/([^/]+)\/pins$/,
      (_ctx, channelId) => world.pins(world.readableChannel(channelId)).map((m) => world.serializeMessage(m)),
    ],
    [
      "GET",
      /^\/channels\/([^/]+)\/messages\/pins$/,
      (_ctx, channelId) => ({
        items: world.pins(world.readableChannel(channelId)).map((m) => ({
          pinned_at: new Date(m.ts + 60000).toISOString().replace("Z", "000+00:00"),
          message: world.serializeMessage(m),
        })),
        has_more: false,
      }),
    ],
    ["GET", /^\/channels\/([^/]+)\/messages$/, listMessages],
    ["GET", /^\/channels\/([^/]+)\/threads\/search$/, searchThreads],
  ];

  /**
   * Handle an /api request. Returns false when the path is not an API path.
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:http").ServerResponse} res
   * @param {URL} url
   * @param {object} entry the request log entry
   */
  async function handle(req, res, url, entry) {
    const match = /^\/api(?:\/v(\d+))?(\/.*)$/.exec(url.pathname);
    if (!match) return false;
    const path = match[2].replace(/\/+$/, "") || "/";
    stats.requestCount += 1;
    if (config.latencyMs > 0) await sleep(config.latencyMs);
    let route = null;
    let captures = [];
    let methodMismatch = false;
    for (const candidate of routes) {
      const m = candidate[1].exec(path);
      if (!m) continue;
      if (candidate[0] !== req.method && !(candidate[0] === "GET" && req.method === "HEAD")) {
        methodMismatch = true;
        continue;
      }
      route = candidate;
      captures = m.slice(1);
      break;
    }
    const routeKey = route ? `${route[0]} ${route[1].source}` : "unmatched";
    const options = route?.[3] || {};
    if (options.rateLimit !== false && config.rateLimitEvery > 0) {
      stats.rateLimitCounter += 1;
      if (stats.rateLimitCounter % config.rateLimitEvery === 0) {
        stats.rateLimited += 1;
        sendJson(res, 429, { message: "You are being rate limited.", retry_after: 0.25, global: false }, {
          ...rateLimitHeaders(routeKey),
          "retry-after": "1",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset-after": "0.250",
          "x-ratelimit-reset": (Date.now() / 1000 + 0.25).toFixed(3),
          "x-ratelimit-scope": "user",
        });
        return true;
      }
    }
    if (options.auth !== false) {
      const valid = auth.isValid(req.headers.authorization);
      entry.authValid = valid;
      if (!valid) {
        stats.unauthorized += 1;
        sendJson(res, 401, { message: "401: Unauthorized", code: 0 }, rateLimitHeaders(routeKey));
        return true;
      }
    }
    if (!route) {
      if (methodMismatch) sendJson(res, 405, { message: "405: Method Not Allowed", code: 0 });
      else sendJson(res, 404, { message: "404: Not Found", code: 0 });
      return true;
    }
    if (options.auth !== false) {
      const flagged = restrictedAnswer(path, url);
      if (flagged) {
        entry.restricted = config.restrict?.mode || true;
        if (flagged.html) {
          const bytes = Buffer.from(flagged.html, "utf8");
          res.writeHead(flagged.status, { "content-type": "text/html; charset=UTF-8", "content-length": bytes.length, server: "cloudflare" });
          res.end(bytes);
        } else {
          sendJson(res, flagged.status, flagged.json, rateLimitHeaders(routeKey));
        }
        return true;
      }
    }
    try {
      // A path id that is not a snowflake: Discord answers 400 50035 (field named after the path segment before it).
      const segments = path.split("/");
      for (const value of captures) {
        if (isSnowflake(value)) continue;
        const before = segments[segments.indexOf(value) - 1];
        const field = before === "guilds" ? "guild_id" : before === "channels" ? "channel_id" : "id";
        throw formError(field, "NUMBER_TYPE_COERCE", `Value "${value}" is not snowflake.`);
      }
      const result = await route[2]({ req, res, url, path }, ...captures);
      const [status, body] = Array.isArray(result) && typeof result[0] === "number" ? result : [200, result];
      sendJson(res, status, body, rateLimitHeaders(routeKey));
    } catch (error) {
      if (error instanceof WorldError) sendJson(res, error.status, error.body, rateLimitHeaders(routeKey));
      else sendJson(res, error?.status || 500, { message: String(error?.message || error), code: 0 });
    }
    return true;
  }

  return { handle };
}
