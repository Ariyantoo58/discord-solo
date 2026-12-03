// NEW (no upstream equivalent; upstream only read through throwaway tabs that let the client fetch one page).
// The paced, GET-only Discord REST reader used by the export and the gap backfill. Every request runs as a fetch()
// INSIDE the realtime tab (same Chrome, cookies, IP and TLS as the official client) with the token from the gateway
// IDENTIFY and the client's own headers mirrored from its real /api requests (X-Super-Properties, locale, timezone).
// Read-only by construction: GET only, and only paths on the allowlist below. One request at a time, paced with
// jitter and periodic pauses; 429 retry_after and X-RateLimit headers are honoured.
// B6 (2026-11-24): an answer that means Discord (or Cloudflare in front of it) is refusing the ACCOUNT or the IP, not
// one channel, stops every read at once and keeps them stopped (also across a restart, the app persists it) until
// the owner has looked at the account and lifts it: JSON codes 40001 / 40002 / 40003, a captcha demand, a 403 or 429
// that is not Discord JSON (a Cloudflare block page), or READER_MAX_CONSECUTIVE_403 403s in a row. 401 stays "login
// required" (the session expired), as before.
import { setTimeout as sleepWithSignal } from "node:timers/promises";
import config from "../config.js";
import log from "../log.js";

const rlog = log.child("[reader]");

// 0.3.0: /users/@me/channels (the DM list) is no longer allowed. The official client takes its Direct Messages panel
// from READY + READY_SUPPLEMENTAL and keeps it current with CHANNEL_CREATE / UPDATE / DELETE; Solo stores exactly those,
// so a REST read of the list would only add a request the client does not make (DEPLOY-0.3.0.md, "DM list").
const ALLOWED_PATHS = [
  /^\/users\/@me$/,
  /^\/users\/@me\/(relationships|guilds)$/,
  /^\/users\/@me\/guilds\/\d{1,25}\/member$/,
  /^\/guilds\/\d{1,25}$/,
  /^\/guilds\/\d{1,25}\/(channels|roles)$/,
  /^\/guilds\/\d{1,25}\/threads\/active$/,
  /^\/channels\/\d{1,25}$/,
  /^\/channels\/\d{1,25}\/messages$/,
  /^\/channels\/\d{1,25}\/pins$/,
  /^\/channels\/\d{1,25}\/threads\/search$/,
  /^\/channels\/\d{1,25}\/threads\/archived\/(public|private)$/,
  /^\/channels\/\d{1,25}\/users\/@me\/threads\/archived\/private$/,
];
const ALLOWED_QUERY = new Set([
  "limit",
  "before",
  "after",
  "around",
  "archived",
  "sort_by",
  "sort_order",
  "offset",
  "with_counts",
  "tag_setting",
]);

export class ReaderError extends Error {
  constructor(code, { status = null, detail = null, discordCode = null } = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.detail = detail;
    this.discordCode = discordCode;
  }
}

/** Codes that stop every read (the export runner treats them as final; the owner must look at the account). */
export const ACCOUNT_FLAG_CODES = Object.freeze(["account_restricted", "captcha_required", "ip_rate_limited"]);
const MINUTE = 60_000;
const ACCOUNT_JSON_CODES = new Set([40001, 40002, 40003]);

/**
 * Does this answer mean Discord is refusing the account / IP (not one channel)? -> { code, kind } or null.
 * `data` = the parsed JSON body (null when the body is not JSON), `text` = the raw body.
 */
export function classifyAccountFlag({ status, data, text = "" }) {
  const discordCode = Number(data?.code);
  if (status !== 401 && ACCOUNT_JSON_CODES.has(discordCode)) return { code: "account_restricted", kind: `discord_${discordCode}` };
  if (data && typeof data === "object" && (Array.isArray(data.captcha_key) || typeof data.captcha_key === "string")) {
    return { code: "captcha_required", kind: "captcha" };
  }
  // A Cloudflare block page is HTML (never parses as JSON); Discord's own answers are JSON objects / arrays.
  const isJson = data !== null && typeof data === "object";
  if (status === 403 && !isJson) return { code: "account_restricted", kind: "non_json_403", sample: String(text).slice(0, 80) };
  if (status === 429 && !isJson) return { code: "ip_rate_limited", kind: "non_json_429", sample: String(text).slice(0, 80) };
  return null;
}

/** Validate + build "/api/v9<path>?<query>" (throws on anything outside the allowlist). */
export function buildApiPath(path, query = {}) {
  if (typeof path !== "string" || !ALLOWED_PATHS.some((re) => re.test(path))) {
    throw new ReaderError("path_not_allowed", { detail: String(path).slice(0, 120) });
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null) continue;
    if (!ALLOWED_QUERY.has(key)) throw new ReaderError("query_not_allowed", { detail: key });
    const text = String(value);
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(text)) throw new ReaderError("query_value_invalid", { detail: key });
    params.set(key, text);
  }
  const qs = params.toString();
  return `/api/v9${path}${qs ? `?${qs}` : ""}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

export class DiscordReader {
  /**
   * @param {object} deps
   * @param {() => Promise<import("patchright").Page|null>} deps.getPage the live realtime page (on the Discord origin)
   * @param {() => string|null} deps.getToken
   * @param {() => object|null} deps.getClientHeaders
   */
  constructor({ getPage, getToken, getClientHeaders, origin = config.discord.origin, pacing = config.reader, budget = null }) {
    this.getPage = getPage;
    this.getToken = getToken;
    this.getClientHeaders = getClientHeaders;
    this.origin = origin;
    this.pacing = pacing;
    this._queue = Promise.resolve();
    this._lastAt = 0;
    this._count = 0;
    this._periodicPauseUntil = 0;
    this._blockedUntil = 0;
    this.stats = { requests: 0, rateLimited: 0, errors: 0, lastAt: null, consecutive403: 0 };
    this.onUnauthorized = null;
    this.onAccountFlag = null; // (block) => void
    this.blocked = null; // { code, kind, status, discordCode, path, at, recentChannels } once Discord flagged it
    this.lastBlock = null; // the block before the last clearBlock (diagnostics, tests)
    this._recent403 = []; // channel ids of the current run of 403 answers
    // Channels of a "403s in a row" block the owner has lifted: a 403 there again is that channel's own "no access",
    // never a new block (otherwise a role-gated category would block every resume, review 2026-11-24).
    this._forgiven403 = new Set();
    // B6: counted reads per minute (rolling hour / 24 h budget), persisted by the app. perHour / perDay are the caps
    // for ALL counted reads. 0.3.0: two kinds are counted, "export" and "monitor" (the live monitor's catch-up, thread
    // lookups, structure repair). The export stops `reserve` short of the caps (left to the monitor); the monitor
    // takes at most `monitor*` of them. Reads without a budget tag are not counted (none in the app; tests only).
    const perHour = budget?.perHour ?? pacing.exportMaxPerHour ?? config.reader.exportMaxPerHour;
    const perDay = budget?.perDay ?? pacing.exportMaxPerDay ?? config.reader.exportMaxPerDay;
    // review 2026-11-27: the monitor's reserve never takes more than half of a cap (caps set at or below the reserve
    // would leave the export 0 reads, i.e. paused for ever)
    this.budget = {
      perHour,
      perDay,
      reserveHour: Math.min(budget?.reserveHour ?? pacing.monitorReservePerHour ?? 0, Math.floor(perHour / 2)),
      reserveDay: Math.min(budget?.reserveDay ?? pacing.monitorReservePerDay ?? 0, Math.floor(perDay / 2)),
      monitorHour: budget?.monitorHour ?? pacing.monitorMaxPerHour ?? perHour,
      monitorDay: budget?.monitorDay ?? pacing.monitorMaxPerDay ?? perDay,
    };
    this._budgetMinutes = new Map(); // minute (epoch / 60 s) -> counted reads sent in it (export + monitor)
    this._monitorMinutes = new Map(); // minute -> monitor reads sent in it
  }

  /**
   * Counted reads in the rolling hour / 24 h, and when the next one of each kind may go if a cap is reached.
   * hour / day / perHour / perDay / resumeAt describe the export (its caps = the caps minus the monitor's reserve);
   * `monitor` the live monitor's view.
   */
  budgetUsage(now = Date.now()) {
    const minute = Math.floor(now / MINUTE);
    const scan = (map) => {
      let hour = 0;
      let day = 0;
      const byAge = [];
      for (const [m, n] of map) {
        if (m <= minute - 24 * 60) {
          map.delete(m);
          continue;
        }
        day += n;
        if (m > minute - 60) hour += n;
        byAge.push([m, n]);
      }
      byAge.sort((a, b) => a[0] - b[0]);
      return { hour, day, byAge };
    };
    const freeAt = (byAge, windowMinutes, used, cap) => {
      // the oldest minutes in the window age out first
      let excess = used - cap + 1;
      for (const [m, n] of byAge) {
        if (m <= minute - windowMinutes) continue;
        excess -= n;
        if (excess <= 0) return (m + windowMinutes + 1) * MINUTE;
      }
      return now + windowMinutes * MINUTE;
    };
    const resumeFor = (pairs) => {
      let resumeAt = null;
      for (const { usage, hourCap, dayCap } of pairs) {
        if (usage.day >= dayCap) resumeAt = Math.max(resumeAt || 0, freeAt(usage.byAge, 24 * 60, usage.day, dayCap));
        if (usage.hour >= hourCap) resumeAt = Math.max(resumeAt || 0, freeAt(usage.byAge, 60, usage.hour, hourCap));
      }
      return resumeAt;
    };
    const total = scan(this._budgetMinutes);
    const monitor = scan(this._monitorMinutes);
    const b = this.budget;
    const exportHour = Math.max(0, b.perHour - b.reserveHour);
    const exportDay = Math.max(0, b.perDay - b.reserveDay);
    return {
      hour: total.hour,
      day: total.day,
      perHour: b.perHour,
      perDay: b.perDay,
      exportPerHour: exportHour,
      exportPerDay: exportDay,
      resumeAt: resumeFor([{ usage: total, hourCap: exportHour, dayCap: exportDay }]),
      monitor: {
        hour: monitor.hour,
        day: monitor.day,
        perHour: Math.min(b.monitorHour, b.perHour),
        perDay: Math.min(b.monitorDay, b.perDay),
        resumeAt: resumeFor([
          { usage: total, hourCap: b.perHour, dayCap: b.perDay },
          { usage: monitor, hourCap: b.monitorHour, dayCap: b.monitorDay },
        ]),
      },
    };
  }

  budgetSnapshot() {
    this.budgetUsage();
    return { minutes: [...this._budgetMinutes.entries()], monitor: [...this._monitorMinutes.entries()] };
  }

  restoreBudget(snapshot) {
    const add = (map, list) => {
      for (const [m, n] of list || []) {
        if (Number.isInteger(m) && Number.isInteger(n) && n > 0) map.set(m, (map.get(m) || 0) + n);
      }
    };
    add(this._budgetMinutes, snapshot?.minutes);
    add(this._monitorMinutes, snapshot?.monitor);
    this.budgetUsage();
  }

  /** Restore a block saved before a restart (the app persists it), or set one. */
  setBlocked(block) {
    this.blocked = block ? { ...block } : null;
  }

  /** Channels already forgiven (restored at boot, see clearBlock). */
  forgive(ids = []) {
    for (const id of ids) if (/^\d{1,25}$/.test(String(id))) this._forgiven403.add(String(id));
    return [...this._forgiven403];
  }

  get forgiven403() {
    return [...this._forgiven403];
  }

  /** The owner looked at the account: reads may run again. */
  clearBlock() {
    const was = this.blocked;
    if (was) this.lastBlock = was;
    if (was?.kind === "consecutive_403") for (const id of was.recentChannels || []) this._forgiven403.add(String(id));
    this.blocked = null;
    this.stats.consecutive403 = 0;
    this._recent403 = [];
    return was;
  }

  _throwIfBlocked() {
    if (this.blocked) {
      throw new ReaderError(this.blocked.code, { status: this.blocked.status, discordCode: this.blocked.discordCode, detail: this.blocked.kind });
    }
  }

  _block(flag, { status, discordCode, path }) {
    // recentChannels: the channels of the run of 403s that led here (they looked like "no access" one by one; the
    // export re-reads them on a resume).
    const channel = /^\/api\/v\d+\/channels\/(\d+)(?:\/|$)/.exec(path || "")?.[1] || null;
    const recentChannels = [...new Set([...this._recent403, channel].filter(Boolean))].slice(-50);
    this.blocked = { code: flag.code, kind: flag.kind, status, discordCode: discordCode ?? null, path, at: new Date().toISOString(), recentChannels };
    this.lastBlock = this.blocked;
    rlog.error("Discord refused the account / IP: every read stopped until the owner checks the account", this.blocked);
    try {
      this.onAccountFlag?.(this.blocked);
    } catch (error) {
      rlog.warn("account flag handler failed", { error });
    }
    return new ReaderError(flag.code, { status, discordCode, detail: flag.kind });
  }

  /** Queue one GET; resolves { status, data }. 4xx answers resolve too (callers decide); 401 also fires onUnauthorized. */
  get(path, query = {}, { signal, budget = null, retry = true } = {}) {
    const apiPath = buildApiPath(path, query); // validate before queueing
    return this._enqueue(() => this._request(apiPath, signal, budget, retry));
  }

  /** Account for a GET made by Discord Web. `send` forwards that request and observes its response. */
  browserHistoryRequest(path, send, { signal, budget = "export" } = {}) {
    if (!/^\/api\/v\d+\/channels\/\d{1,25}(?:\/messages)?$/.test(path)) {
      return Promise.reject(new ReaderError("path_not_allowed"));
    }
    return this._enqueue(async () => {
      await this._reserve(signal, budget);
      const response = this._inspectResponse(path, await this._sendRead(send));
      if (response.status === 429) {
        throw new ReaderError("browser_rate_limited", { status: 429, detail: new Date(this._blockedUntil).toISOString() });
      }
      if (response.status >= 500) throw new ReaderError("history_server_error", { status: response.status });
      return response;
    });
  }

  _enqueue(request) {
    if (this.blocked) {
      const { code, status, discordCode, kind } = this.blocked;
      return Promise.reject(new ReaderError(code, { status, discordCode, detail: kind }));
    }
    const run = this._queue.then(request);
    this._queue = run.catch(() => {});
    return run;
  }

  async _pace(signal) {
    const { minIntervalMs, jitterMs } = this.pacing;
    const next = Math.max(this._lastAt + minIntervalMs + Math.random() * jitterMs, this._periodicPauseUntil, this._blockedUntil);
    const wait = next - Date.now();
    if (wait > 0) {
      await sleepWithSignal(wait, undefined, { signal }).catch((error) => {
        if (signal?.aborted) throw new ReaderError("aborted");
        throw error;
      });
    }
    if (signal?.aborted) throw new ReaderError("aborted");
  }

  async _reserve(signal, budget) {
    if (signal?.aborted) throw new ReaderError("aborted");
    this._throwIfBlocked();
    await this._pace(signal);
    this._throwIfBlocked();
    if (budget !== "export" && budget !== "monitor") return;
    const usage = this.budgetUsage();
    const resumeAt = budget === "export" ? usage.resumeAt : usage.monitor.resumeAt;
    if (resumeAt) throw new ReaderError("read_budget", { detail: new Date(resumeAt).toISOString() });
    const minute = Math.floor(Date.now() / MINUTE);
    this._budgetMinutes.set(minute, (this._budgetMinutes.get(minute) || 0) + 1);
    if (budget === "monitor") this._monitorMinutes.set(minute, (this._monitorMinutes.get(minute) || 0) + 1);
  }

  async _sendRead(send) {
    this._lastAt = Date.now();
    this._count += 1;
    this.stats.requests += 1;
    this.stats.lastAt = this._lastAt;
    try {
      return await send();
    } finally {
      const { pauseEvery, pauseMinMs, pauseMaxMs } = this.pacing;
      if (pauseEvery > 0 && this._count % pauseEvery === 0) {
        const pauseMs = pauseMinMs + Math.random() * Math.max(0, pauseMaxMs - pauseMinMs);
        this._periodicPauseUntil = Date.now() + pauseMs;
      }
    }
  }

  async _request(apiPath, signal, budget, retry) {
    let attempt = 0;
    for (;;) {
      await this._reserve(signal, budget);
      const token = this.getToken();
      if (!token) throw new ReaderError("no_token");
      const page = await this.getPage();
      if (!page || page.isClosed()) throw new ReaderError("no_page");
      const mirrored = this.getClientHeaders() || {};
      const headers = { ...mirrored, authorization: token };
      if (!headers["x-discord-locale"]) headers["x-discord-locale"] = "en-US";
      let result;
      try {
        result = await this._sendRead(() => page.evaluate(
          async ({ url, headers: h, referrer, timeoutMs }) => {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
              const response = await fetch(url, {
                method: "GET",
                headers: h,
                credentials: "include",
                referrer,
                signal: controller.signal,
              });
              const text = await response.text();
              const pick = {};
              for (const name of [
                "retry-after",
                "x-ratelimit-remaining",
                "x-ratelimit-reset-after",
                "x-ratelimit-scope",
                "x-ratelimit-global",
                "content-type",
              ]) {
                const v = response.headers.get(name);
                if (v !== null) pick[name] = v;
              }
              return { status: response.status, text, headers: pick };
            } finally {
              clearTimeout(timer);
            }
          },
          {
            url: `${this.origin}${apiPath}`,
            headers,
            referrer: `${this.origin}/channels/@me`,
            timeoutMs: this.pacing.timeoutMs,
          }
        ));
      } catch (error) {
        // Page navigating / reloading (gateway recovery) or the fetch aborted: wait and retry.
        attempt += 1;
        this.stats.errors += 1;
        if (!retry || attempt > this.pacing.maxRetries) {
          throw new ReaderError("transport_failed", { detail: String(error?.message || error).slice(0, 200) });
        }
        await sleep(Math.min(30_000, 1000 * 2 ** attempt));
        continue;
      }

      const response = this._inspectResponse(apiPath, result);
      const { status } = response;
      if (status === 429) {
        if (!retry || ++attempt > this.pacing.maxRetries + 5) throw new ReaderError("rate_limited", { status });
        continue;
      }
      if (status >= 500) {
        attempt += 1;
        this.stats.errors += 1;
        if (!retry || attempt > this.pacing.maxRetries) throw new ReaderError("server_error", { status });
        await sleep(Math.min(60_000, 2000 * 2 ** attempt));
        continue;
      }
      return response;
    }
  }

  _inspectResponse(apiPath, { status, text, headers: rh }) {
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    const plainPath = apiPath.split("?")[0];
    const flag = classifyAccountFlag({ status, data, text });
    if (flag) throw this._block(flag, { status, discordCode: data?.code ?? null, path: plainPath });
    const channel403 = status === 403 ? /^\/api\/v\d+\/channels\/(\d+)(?:\/|$)/.exec(plainPath)?.[1] : null;
    if (status === 403 && (!channel403 || !this._forgiven403.has(channel403))) {
      this.stats.consecutive403 += 1;
      if (channel403) this._recent403 = [...this._recent403, channel403].slice(-50);
      if (this.stats.consecutive403 >= (this.pacing.maxConsecutive403 ?? 5)) {
        throw this._block({ code: "account_restricted", kind: "consecutive_403" }, { status, discordCode: data?.code ?? null, path: plainPath });
      }
    } else if (status < 400 || status === 404) {
      this.stats.consecutive403 = 0;
      this._recent403 = [];
    }
    // Respect the bucket even on success: no remaining calls -> wait for the reset.
    const resetAfter = Number(rh["x-ratelimit-reset-after"]);
    if (rh["x-ratelimit-remaining"] === "0" && Number.isFinite(resetAfter) && resetAfter >= 0) {
      this._blockedUntil = Math.max(this._blockedUntil, Date.now() + Math.min(resetAfter, 600) * 1000);
    }
    if (status === 429) {
      this.stats.rateLimited += 1;
      const retry = data?.retry_after ?? rh["retry-after"] ?? 5;
      const waitMs = Number.isFinite(Number(retry)) ? Math.max(0, Number(retry) * 1000) : Math.max(0, Date.parse(retry) - Date.now()) || 5000;
      rlog.warn("rate limited", { waitMs, global: Boolean(data?.global), path: plainPath });
      this._blockedUntil = Math.max(this._blockedUntil, Date.now() + Math.max(500, waitMs));
    }
    if (status === 401) {
      this.onUnauthorized?.();
      throw new ReaderError("unauthorized", { status });
    }
    return { status, data, discordCode: data?.code ?? null };
  }
}
