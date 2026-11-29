// Adapted from discord-servers @ 6fb48947: src/services/discord/discord-browser.js listenForGatewayEvents
// (:3105-4526). Kept: the tap (page.on("websocket") + per-socket decoder), token capture from IDENTIFY/RESUME
// (framesent), READY/RESUMED = healthy, NATIVE RECONNECT FIRST (a closed socket arms a 15 s safety net; the page is
// reloaded only if Discord's own client has not reconnected by then), make-before-break (a close of a superseded
// socket is ignored), a reload that lands on /login = login required (terminal, no loop), a liveness probe before a
// reload (a detached page is recreated instead), the reload -> recreate -> park circuit breaker, the browser "online"
// hint, THREAD_CREATE-without-first_message buffering (upstream :4339-4398). Dropped: the multi-slave recovery
// supervisor, the global reload slot (one browser here), age-based recycle (off upstream too), stability metrics.
// B3 (2026-11-24): a reload / recreate / first open that fails because Discord cannot be reached at all (net::ERR_*,
// a navigation timeout) puts the tap in phase "offline": those attempts never count toward the breaker (nothing
// reached Discord), and the page is re-opened with a backoff (5 s doubling to 60 s) until the network is back; then
// the client reconnects and the tap is "connected" again by itself. Upstream paused reload / recreate during a
// confirmed network outage the same way (discord-browser.js:4002-4016). The safety nets after a reload / recreate
// are upstream's 25 s / 30 s (":3686, :3797-3799: at 15 s only ~42% of native reconnects had completed").
import { EventEmitter } from "node:events";
import net from "node:net";
import config from "../config.js";
import log from "../log.js";
import { isClientUrl, isLoginUrl, landedOnLogin } from "./browser.js";
import { createGatewayDecoder, extractGatewayAuthToken, outboundSubscriptionGuilds } from "./gateway-decoder.js";
import { gatewayCompression, isDiscordGatewayWsUrl } from "./gateway-url.js";

const glog = log.child("[gateway]");

const BROWSER_STUCK_MS_DEFAULT = 10 * 60_000;
export const DEFAULT_TIMINGS = Object.freeze({
  safetyNetMs: 15_000, // wait this long for Discord's own reconnect before reloading
  firstConnectMs: 20_000, // first READY after start
  afterReloadMs: 25_000, // READY / RESUMED after a reload (upstream 25 s)
  afterRecreateMs: 30_000, // READY after a recreated tab (upstream 30 s)
  offlineBackoffMs: [5_000, 10_000, 20_000, 30_000, 60_000], // re-open attempts while Discord is unreachable
  browserStuckMs: BROWSER_STUCK_MS_DEFAULT, // "offline" in the browser while this machine reaches Discord -> park
  restartBackoffMs: [500, 2_000, 5_000, 15_000, 30_000],
  reloadTimeoutMs: 15_000,
  livenessTimeoutMs: 5_000,
  staleFramesMs: 150_000, // heartbeat ACKs arrive every ~41 s; silence this long = a dead socket
  watchdogEveryMs: 30_000,
  threadBufferMs: 1_500,
  maxReloadAttempts: 5,
  maxRecreateAttempts: 3,
  unhealthyMaxMs: 90_000, // flapping sockets without READY / RESUMED this long -> reload anyway
});

const CLIENT_HEADERS = ["authorization", "x-super-properties", "x-discord-locale", "x-discord-timezone", "x-debug-options"];

// A navigation that failed because Discord could not be reached at all (no answer from the network): nothing reached
// Discord, so it is not a page problem and never counts toward the breaker.
const NETWORK_ERROR =
  /net::ERR_(INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|CONNECTION_(REFUSED|RESET|CLOSED|ABORTED|FAILED|TIMED_OUT)|ADDRESS_(UNREACHABLE|INVALID)|NETWORK_(CHANGED|ACCESS_DENIED|IO_SUSPENDED)|TIMED_OUT|EMPTY_RESPONSE|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|SOCKET_NOT_CONNECTED|HTTP2_PROTOCOL_ERROR|QUIC_PROTOCOL_ERROR|SSL_PROTOCOL_ERROR|DNS_)|Timeout \d+ms exceeded/i;

export function isNetworkError(error) {
  return NETWORK_ERROR.test(String(error?.message || error || ""));
}

const NAVIGATION_TIMEOUT = /Timeout \d+ms exceeded/i;
const OUTAGE_MEMORY_MS = 30 * 60_000;

/**
 * Can THIS machine reach the Discord origin at all? A bare TCP connect (no TLS, no HTTP: nothing reaches Discord's
 * application). Used only to tell "the line is down" from "the page is slow / the browser is stuck" (review
 * 2026-11-24).
 */
export function tcpReachable(origin, timeoutMs = 5000) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return Promise.resolve(false);
  }
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  return new Promise((resolve) => {
    const socket = net.connect({ host: url.hostname, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export class GatewayTap extends EventEmitter {
  constructor({ browser, pageKey = "realtime", origin = config.discord.origin, timings = {}, reachable = null }) {
    super();
    this.browser = browser;
    this.pageKey = pageKey;
    this.origin = origin;
    this._reachable = reachable || (() => tcpReachable(this.origin));
    this.t = { ...DEFAULT_TIMINGS, ...timings };
    this.page = null;
    this.phase = "idle";
    this.token = null;
    this.clientHeaders = null;
    this.subscribedGuilds = new Set();
    this.heartbeatIntervalMs = null;
    this.lastSeq = null;
    this.stats = {
      connections: 0,
      disconnects: 0,
      reloads: 0,
      recreates: 0,
      readies: 0,
      resumes: 0,
      startedAt: null,
      lastConnectedAt: null,
      lastClosedAt: null,
      lastFrameAt: null,
      lastReadyAt: null,
      lastResumedAt: null,
      lastDispatchAt: null,
      offlineSince: null, // B3: Discord unreachable from the browser since
      offlineProbes: 0,
      nextProbeAt: null,
      lastOfflineError: null,
      outages: 0,
      browserStuckSince: null, // offline in the browser while this machine reaches Discord fine
    };
    this.failedReason = null;
    this._lastOfflineEnd = 0;
    this._lastOfflineProbes = 0;
    this._ws = { seen: false, healthy: false, current: null };
    this._timers = { safety: null, restart: null, watchdog: null };
    this._restart = { scheduled: false, attempts: 0, recreates: 0 };
    this._decoders = new Set();
    this._threadBuffer = new Map(); // threadId -> { data, timer }
    this._stopped = true;
    this._recreating = false;
    this._attached = new WeakSet();
    this._attaching = null;
  }

  _setPhase(phase, reason = null) {
    if (this.phase === phase) return;
    this.phase = phase;
    this.emit("phase", { phase, reason });
  }

  get healthy() {
    return this._ws.seen && this._ws.healthy;
  }

  async start() {
    this._stopped = false;
    this._restart = { scheduled: false, attempts: 0, recreates: 0 };
    this.stats.startedAt = Date.now();
    this._unhealthySince = Date.now();
    this._setPhase("starting");
    const page = await this.browser.getPage(this.pageKey);
    await this._attach(page);
    if (this._stopped) return; // stopped while the tab was being prepared
    this._startWatchdog();
    try {
      await this._open(page, this.t.firstConnectMs);
    } catch (error) {
      if (this._stopped) return; // stopped meanwhile: not a failure
      // Discord unreachable at start (the Dell came up before its network, an outage): wait for it, do not fail.
      if (!isNetworkError(error) || !(await this._networkFailure("start", error, { offline: false }))) throw error;
    }
  }

  async _open(page, safetyNetMs = this.t.firstConnectMs) {
    await page.goto(`${this.origin}/channels/@me`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    if (await landedOnLogin(page, this.origin)) {
      this._loginRequired("realtime_open_login_page");
      return;
    }
    this._armSafetyNet(safetyNetMs);
  }

  /** B3: Discord cannot be reached from the browser. Re-open the page with a backoff; no breaker counting. */
  _enterOffline(reason, error) {
    if (this._stopped || this.phase === "login_required") return;
    const message = String(error?.message || error || "").split("\n")[0].slice(0, 200);
    if (this.phase !== "offline") {
      this.stats.offlineSince = Date.now();
      // A new outage soon after the last one continues its backoff (a flapping line costs fewer reloads).
      this.stats.offlineProbes = Date.now() - this._lastOfflineEnd < OUTAGE_MEMORY_MS ? this._lastOfflineProbes : 0;
      this.stats.browserStuckSince = null;
      this.stats.outages += 1;
      glog.warn("Discord is unreachable from the browser; waiting for the network", { reason, error: message });
      this._setPhase("offline", reason);
    }
    this.stats.lastOfflineError = message;
    this._ws = { seen: false, healthy: false, current: null };
    const backoff = this.t.offlineBackoffMs;
    const base = backoff[Math.min(this.stats.offlineProbes, backoff.length - 1)];
    const delay = Math.round(base + Math.random() * Math.min(1000, base * 0.1));
    this.stats.offlineProbes += 1;
    this.stats.nextProbeAt = Date.now() + delay;
    clearTimeout(this._timers.safety);
    this._timers.safety = null;
    this._scheduleRestart("offline_probe", delay);
  }

  _leaveOffline(reason) {
    if (this.stats.offlineSince === null) return;
    glog.info("Discord reachable again", { reason, offlineMs: Date.now() - this.stats.offlineSince, probes: this.stats.offlineProbes });
    this.stats.offlineSince = null;
    this.stats.nextProbeAt = null;
    this.stats.browserStuckSince = null;
    this._lastOfflineEnd = Date.now();
    this._lastOfflineProbes = this.stats.offlineProbes;
    // The outage does not count as "unhealthy too long": the client gets its normal time to connect from now on.
    if (!this.healthy) this._unhealthySince = Date.now();
  }

  /** The owner's "Coba sekarang" while offline: check the network now instead of at the next backoff step. */
  probeNow() {
    if (this.phase !== "offline" || this._stopped) return false;
    clearTimeout(this._timers.restart);
    this._timers.restart = null;
    this._restart.scheduled = false;
    this._scheduleRestart("owner_probe", 0);
    return true;
  }

  async stop() {
    this._stopped = true;
    // Never close the tab while its bindings are still being installed: Patchright answers an exposeFunction /
    // addInitScript for a page it already forgot with an uncaught error (seen 2026-11-24: Stop right after a login).
    if (this._attaching) await Promise.race([this._attaching.catch(() => {}), new Promise((r) => setTimeout(r, 5000).unref?.())]);
    for (const key of Object.keys(this._timers)) {
      clearTimeout(this._timers[key]);
      clearInterval(this._timers[key]);
      this._timers[key] = null;
    }
    for (const decoder of this._decoders) decoder.close();
    this._decoders.clear();
    for (const { timer } of this._threadBuffer.values()) clearTimeout(timer);
    this._threadBuffer.clear();
    this._ws = { seen: false, healthy: false, current: null };
    this.page = null;
    await this.browser.closePage(this.pageKey);
    this._setPhase("stopped");
  }

  async _attach(page) {
    this.page = page;
    if (this._attached.has(page)) return;
    this._attached.add(page);

    this._attaching = (async () => {
      try {
        await page.exposeFunction("__soloGatewayOnline", () => {
          glog.info("browser reports network online; checking the gateway");
          if (this.phase === "offline") this.probeNow();
          else if (this.phase === "failed") this.emit("online_hint"); // parked: the session decides (rate-limited)
          else this._scheduleRestart("network_online", 0);
        });
        await page.addInitScript(() => {
          window.addEventListener("online", () => {
            if (typeof window.__soloGatewayOnline === "function") window.__soloGatewayOnline();
          });
        });
      } catch {
        // already exposed on this page
      }
    })();
    try {
      await this._attaching;
    } finally {
      this._attaching = null;
    }

    page.on("request", (request) => {
      const url = request.url();
      if (!url.startsWith(`${this.origin}/api/`)) return;
      request
        .allHeaders()
        .then((headers) => {
          if (!headers.authorization || !headers["x-super-properties"]) return;
          const picked = {};
          for (const name of CLIENT_HEADERS) if (headers[name]) picked[name] = headers[name];
          const first = !this.clientHeaders;
          this.clientHeaders = picked;
          if (first) this.emit("headers");
        })
        .catch(() => {});
    });

    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame() || this._stopped) return;
      if (isLoginUrl(frame.url(), this.origin)) this._loginRequired("navigated_to_login");
    });
    // Only the CURRENT page's death matters; a page we are replacing ourselves closes on purpose (review #6).
    page.on("crash", () => {
      if (!this._stopped && this.page === page && !this._recreating) this._scheduleRestart("page_crash", 0);
    });
    page.on("close", () => {
      if (!this._stopped && this.page === page && !this._recreating) this._scheduleRestart("page_closed", 0);
    });
    page.on("websocket", (ws) => this._onSocket(ws));
  }

  _onSocket(ws) {
    const url = ws.url();
    if (!isDiscordGatewayWsUrl(url)) return;
    this._ws.seen = true;
    this._ws.healthy = false;
    this._ws.current = ws; // newest socket wins (make-before-break)
    this.stats.connections += 1;
    this.stats.lastConnectedAt = Date.now();
    glog.info("gateway socket opened", { reconnect: this.stats.connections > 1, compress: gatewayCompression(url) });
    this._armSafetyNet(this.t.safetyNetMs, { keepPending: true });

    let decoder;
    try {
      decoder = createGatewayDecoder(gatewayCompression(url), {
        onMessage: (message) => this._onMessage(message, ws),
        onError: (error) => {
          glog.error("gateway decode error", { error });
          this._scheduleRestart("decode_error");
        },
      });
    } catch (error) {
      glog.error("gateway compression unsupported", { error });
      this._scheduleRestart("decoder_unavailable");
      return;
    }
    this._decoders.add(decoder);

    ws.on("framesent", (frame) => {
      const auth = extractGatewayAuthToken(frame);
      if (auth?.token) {
        const changed = auth.token !== this.token;
        this.token = auth.token;
        if (changed) this.emit("token");
      }
      for (const guildId of outboundSubscriptionGuilds(frame)) {
        this.subscribedGuilds.add(guildId);
        this.emit("subscribed", { guildId });
      }
    });
    ws.on("framereceived", (frame) => decoder.write(frame));
    let gone = false;
    const onGone = (source) => {
      if (gone) return; // "socketerror" is followed by "close": one disconnect, counted once
      gone = true;
      decoder.close();
      this._decoders.delete(decoder);
      if (this._ws.current && this._ws.current !== ws) return; // superseded socket: history, not a disconnect
      if (this._stopped) return;
      this.stats.disconnects += 1;
      this.stats.lastClosedAt = Date.now();
      this._ws = { seen: false, healthy: false, current: null };
      if (!this._unhealthySince) this._unhealthySince = Date.now();
      glog.warn("gateway socket closed; waiting for the client's own reconnect", { source });
      if (this.phase !== "login_required") this._setPhase("reconnecting", source);
      this._armSafetyNet(this.t.safetyNetMs, { keepPending: true });
    };
    ws.on("close", () => onGone("close"));
    ws.on("socketerror", () => onGone("socketerror"));
  }

  _onMessage(message, ws) {
    if (ws !== this._ws.current) return;
    const now = Date.now();
    this.stats.lastFrameAt = now;
    if (message.op === 11) return; // heartbeat ACK
    if (message.op === 10) {
      this.heartbeatIntervalMs = Number(message.d?.heartbeat_interval) || null;
      return;
    }
    if (message.op !== 0 || !message.t) return;
    if (Number.isFinite(message.s)) this.lastSeq = message.s;
    const { t, d } = message;
    if (t === "READY" || t === "RESUMED") {
      this._ws.healthy = true;
      this._unhealthySince = null;
      this._restart.attempts = 0;
      this._restart.recreates = 0;
      clearTimeout(this._timers.safety);
      this._timers.safety = null;
      if (t === "READY") {
        this.stats.readies += 1;
        this.stats.lastReadyAt = now;
        this.subscribedGuilds.clear(); // a fresh session holds no big-server subscriptions
      } else {
        this.stats.resumes += 1;
        this.stats.lastResumedAt = now;
      }
      this._leaveOffline(t.toLowerCase());
      this.failedReason = null;
      this._setPhase("connected", t.toLowerCase());
    }
    this.stats.lastDispatchAt = now;

    if (t === "THREAD_CREATE" && d?.id && !d.first_message) {
      const timer = setTimeout(() => {
        const held = this._threadBuffer.get(d.id);
        if (!held) return;
        this._threadBuffer.delete(d.id);
        this._emitDispatch("THREAD_CREATE", held.data, message.s, now);
      }, this.t.threadBufferMs);
      timer.unref?.();
      this._threadBuffer.set(d.id, { data: d, timer });
      return;
    }
    // A THREAD_UPDATE / THREAD_DELETE for a thread still held in the buffer applies to the held create (review #23):
    // the create must never be released afterwards with older data, nor resurrect a deleted thread.
    if ((t === "THREAD_UPDATE" || t === "THREAD_DELETE") && d?.id && this._threadBuffer.has(d.id)) {
      const held = this._threadBuffer.get(d.id);
      if (t === "THREAD_DELETE") {
        clearTimeout(held.timer);
        this._threadBuffer.delete(d.id);
      } else {
        held.data = { ...held.data, ...d };
      }
    }
    if (t === "MESSAGE_CREATE" && d?.channel_id && this._threadBuffer.has(d.channel_id)) {
      const held = this._threadBuffer.get(d.channel_id);
      this._threadBuffer.delete(d.channel_id);
      clearTimeout(held.timer);
      this._emitDispatch("THREAD_CREATE", { ...held.data, first_message: d }, message.s, now);
    }
    this._emitDispatch(t, d, message.s, now);
  }

  _emitDispatch(t, d, s, receivedAt) {
    try {
      this.emit("dispatch", { t, d, s, receivedAt });
    } catch (error) {
      glog.error("dispatch handler failed", { t, error });
    }
  }

  /**
   * keepPending: a countdown already running is NOT pushed back. Used for socket churn: while Discord is down the
   * client retries its gateway every 1-2 s, and each failed socket used to restart the 15 s countdown, so it never
   * fired and the outage showed only after the 90 s watchdog (seen in the container with the production timings).
   */
  _armSafetyNet(delayMs, { keepPending = false } = {}) {
    if (keepPending && this._timers.safety) return;
    clearTimeout(this._timers.safety);
    this._timers.safety = setTimeout(() => {
      this._timers.safety = null;
      if (this._stopped || this.phase === "login_required" || this.phase === "offline") return;
      if (this.healthy) return; // the client reconnected on its own: nothing to do (the happy path)
      glog.warn("no healthy gateway in time; reloading", { waitedMs: delayMs });
      this._scheduleRestart("missing_gateway_ws", 0);
    }, delayMs);
    this._timers.safety.unref?.();
  }

  _startWatchdog() {
    clearInterval(this._timers.watchdog);
    this._timers.watchdog = setInterval(() => {
      if (this._stopped) return;
      // Sockets that keep opening and dying without a READY re-arm the safety net forever: bound that too.
      if (
        !this.healthy &&
        this._unhealthySince &&
        Date.now() - this._unhealthySince > this.t.unhealthyMaxMs &&
        !this._restart.scheduled &&
        !["login_required", "failed", "offline"].includes(this.phase)
      ) {
        glog.warn("no healthy gateway for too long; reloading", { unhealthyMs: Date.now() - this._unhealthySince });
        this._unhealthySince = Date.now();
        this._scheduleRestart("unhealthy_too_long", 0);
        return;
      }
      if (this.phase !== "connected") return;
      const last = this.stats.lastFrameAt || this.stats.lastConnectedAt || 0;
      if (Date.now() - last > this.t.staleFramesMs) {
        glog.warn("gateway silent too long; treating the socket as dead", { silentMs: Date.now() - last });
        this._ws.healthy = false;
        this._unhealthySince = Date.now();
        this._setPhase("reconnecting", "stale_frames");
        this._scheduleRestart("stale_frames", 0);
      }
    }, this.t.watchdogEveryMs);
    this._timers.watchdog.unref?.();
  }

  _loginRequired(reason) {
    if (this.phase === "login_required") return;
    clearTimeout(this._timers.safety);
    clearTimeout(this._timers.restart);
    this._timers.safety = null;
    this._timers.restart = null;
    this._restart.scheduled = false;
    glog.warn("Discord session expired: login required", { reason });
    this._setPhase("login_required", reason);
    this.emit("login_required", { reason });
  }

  _scheduleRestart(reason, delayOverride = null) {
    if (this._stopped || this.phase === "login_required" || this.phase === "failed") return;
    if (this._restart.scheduled) return;
    this._restart.scheduled = true;
    const backoff = this.t.restartBackoffMs;
    const delay = delayOverride ?? backoff[Math.min(this._restart.attempts, backoff.length - 1)];
    this._timers.restart = setTimeout(() => {
      this._timers.restart = null;
      this._runRestart(reason).catch((error) => glog.error("restart failed", { reason, error }));
    }, delay);
    this._timers.restart.unref?.();
  }

  async _isPageLive(page) {
    if (!page || page.isClosed()) return false;
    try {
      const value = await Promise.race([
        page.evaluate(() => 1 + 1),
        new Promise((_, reject) => setTimeout(() => reject(new Error("liveness_timeout")), this.t.livenessTimeoutMs)),
      ]);
      return value === 2;
    } catch {
      return false;
    }
  }

  async _runRestart(reason) {
    this._restart.scheduled = false;
    if (this._stopped || this.phase === "login_required" || this._recreating) return;
    if (this.healthy) {
      this._restart.attempts = 0;
      return;
    }
    const page = this.page;
    const offline = this.phase === "offline";
    if (!(await this._isPageLive(page)) || (!offline && this._restart.attempts >= this.t.maxReloadAttempts)) {
      await this._recreate(`${reason}:${page && !page.isClosed() ? "breaker" : "dead_page"}`);
      return;
    }
    if (!offline) this._restart.attempts += 1;
    this.stats.reloads += 1;
    for (const decoder of this._decoders) decoder.close();
    this._decoders.clear();
    this._ws = { seen: false, healthy: false, current: null };
    glog.info(offline ? "re-opening the realtime page (Discord was unreachable)" : "reloading the realtime page", {
      reason,
      attempt: offline ? this.stats.offlineProbes : this._restart.attempts,
    });
    try {
      // Offline: open the client again (the tab shows Chrome's error page); otherwise a plain reload, as upstream.
      await this.browser._withRealtimePageLock(() =>
        offline
          ? page.goto(`${this.origin}/channels/@me`, { waitUntil: "domcontentloaded", timeout: this.t.reloadTimeoutMs })
          : page.reload({ waitUntil: "domcontentloaded", timeout: this.t.reloadTimeoutMs })
      );
      if (await landedOnLogin(page, this.origin)) {
        this._loginRequired("reload_landed_on_login");
        return;
      }
      if (!isClientUrl(page.url(), this.origin)) {
        await page.goto(`${this.origin}/channels/@me`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      }
      if (offline) {
        // The page loaded again: Discord is reachable. The client connects its gateway; the safety net watches it.
        // (Its READY may already have arrived while the login-redirect check waited: then it is "connected" already.)
        this._leaveOffline("page_loaded");
        this._restart.attempts = 0;
        if (this.phase === "offline") this._setPhase("reconnecting", "network_back");
      }
      this._armSafetyNet(this.t.afterReloadMs);
    } catch (error) {
      if (isNetworkError(error) && !this._stopped) {
        if (await this._networkFailure(`${reason}:reload_failed`, error, { offline })) return;
      }
      if (this._stopped) return;
      glog.warn("reload failed", { reason, error: error?.message });
      this._scheduleRestart(`${reason}:reload_failed`);
    }
  }

  /**
   * A navigation failed with a network-looking error. Returns true when it was handled as "offline" (nothing reached
   * Discord: never counted toward the breaker), false when it is a page problem after all (the caller counts it).
   *   - a timeout while this machine DOES reach Discord over TCP = a slow / hanging page, not an outage;
   *   - offline in the browser while this machine reaches Discord for BROWSER_STUCK_MS = the browser is stuck: park
   *     with "browser_network_stuck" (the session restarts Chrome).
   */
  async _networkFailure(reason, error, { offline }) {
    const reachable = await Promise.resolve(this._reachable()).catch(() => false);
    if (this._stopped) return true;
    if (reachable && NAVIGATION_TIMEOUT.test(String(error?.message || ""))) {
      if (offline) {
        this._leaveOffline("tcp_reachable");
        this._setPhase("reconnecting", "page_timeout");
      }
      glog.warn("the page did not load in time although Discord is reachable: a page problem, not an outage", { reason });
      return false;
    }
    if (!offline) this._restart.attempts = Math.max(0, this._restart.attempts - 1); // nothing reached Discord
    if (reachable) {
      if (!this.stats.browserStuckSince) this.stats.browserStuckSince = Date.now();
      if (Date.now() - this.stats.browserStuckSince >= this.t.browserStuckMs) {
        this._park("browser_network_stuck");
        return true;
      }
    } else {
      this.stats.browserStuckSince = null;
    }
    this._enterOffline(reason, error);
    if (reachable && !this.stats.browserStuckSince) this.stats.browserStuckSince = Date.now();
    return true;
  }

  _park(reason) {
    glog.error("gateway recovery exhausted; parking the listener", { reason });
    this.failedReason = String(reason || "").slice(0, 200);
    clearTimeout(this._timers.safety);
    clearTimeout(this._timers.restart);
    this._timers.safety = null;
    this._timers.restart = null;
    this._restart.scheduled = false;
    this._setPhase("failed", reason);
    this.emit("failed", { reason });
  }

  async _recreate(reason) {
    const offline = this.phase === "offline";
    if (!offline && this._restart.recreates >= this.t.maxRecreateAttempts) {
      this._park(reason);
      return;
    }
    if (!offline) this._restart.recreates += 1;
    this._restart.attempts = 0;
    this.stats.recreates += 1;
    for (const decoder of this._decoders) decoder.close();
    this._decoders.clear();
    this._ws = { seen: false, healthy: false, current: null };
    glog.warn("recreating the realtime page", { reason, recreate: this._restart.recreates });
    this._recreating = true;
    this.page = null;
    try {
      const page = await this.browser.recreatePage(this.pageKey);
      this._recreating = false;
      await this._attach(page);
      await this._open(page, this.t.afterRecreateMs);
      if (this.phase === "offline") {
        this._leaveOffline("page_recreated");
        this._setPhase("reconnecting", "network_back");
      }
    } catch (error) {
      this._recreating = false;
      if (!this.browser.isLaunched) {
        glog.error("recreate failed: the browser is gone", { reason, error: error?.message });
        this._park("browser_gone");
        return;
      }
      if (isNetworkError(error) && !this._stopped) {
        const recreates = this._restart.recreates;
        if (await this._networkFailure(`${reason}:recreate_failed`, error, { offline })) {
          if (!offline) this._restart.recreates = Math.max(0, recreates - 1); // nothing reached Discord
          return;
        }
      }
      if (this._stopped) return;
      glog.error("recreate failed", { reason, error: error?.message });
      this._scheduleRestart(`${reason}:recreate_failed`);
    }
  }
}
