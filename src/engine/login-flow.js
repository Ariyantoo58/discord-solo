// Adapted from discord-servers @ 6fb48947: src/services/discord/login-screencast-broker.js (single-user:
// no slave index, no isSync locks, no restricted Sales-Maintainer gate). The live "Sign in again": the login tab is
// streamed to the owner's browser, his pointer / keys are dispatched into it.
//
// Success (B1, 2026-11-24; the main app's fix of the same day: questlogin-20261124 e60f9992 waitForDiscordLoginSuccess)
// = the account is logged in, read three ways, never while the login tab is on a sign-in / sign-up page:
//   "url":   the login tab reaches the client (/channels/...);
//   "ready": the login tab is on any other page of the logged-in client (Discord landed a real login on its Quests
//            page, /quest-home, on 2026-11-23) and its own gateway READY names the user;
//   "probe": the tab stays on such a page without a READY: a separate tab opens the client and reads its READY
//            (upstream getLoggedInIdentity), at most every probeIntervalMs.
// WHICH account it is is decided afterwards exactly as before (session.startLogin compares the READY user with the
// account this install holds: a different user = wrong_account).
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import config from "../config.js";
import log from "../log.js";
import { isClientUrl, isLoggedInClientPage, isTypingUrl, landedOnLogin } from "./browser.js";
import { createGatewayDecoder } from "./gateway-decoder.js";
import { gatewayCompression, isDiscordGatewayWsUrl } from "./gateway-url.js";
import { startScreencast } from "./screencast.js";

const llog = log.child("[login]");
const PAGE_KEY = "login";

const readyUserOf = (m) =>
  m?.op === 0 && m.t === "READY" && m.d?.user?.id
    ? {
        id: String(m.d.user.id),
        username: m.d.user.username ?? null,
        globalName: m.d.user.global_name ?? null,
        avatar: m.d.user.avatar ?? null,
        email: typeof m.d.user.email === "string" ? m.d.user.email : null,
      }
    : null;

/**
 * Follow the gateway READY users seen on `page`'s sockets. Returns
 *   promise    the first READY user (kept for older callers)
 *   current()  the user of the newest READY whose socket is still open, or null. Forgotten when that socket closes or
 *              the page goes to a sign-in / sign-up page, so a READY from before a logout never counts for a new login.
 *   next(ms)   current() now, else the next READY user within ms, else null
 */
export function watchReadyUser(page, { origin = config.discord.origin } = {}) {
  let resolveFirst;
  const promise = new Promise((resolve) => {
    resolveFirst = resolve;
  });
  let latest = null; // { user, ws }
  const waiters = new Set();
  const decoders = new Set();
  const onSocket = (ws) => {
    const url = ws.url();
    if (!isDiscordGatewayWsUrl(url)) return;
    let decoder;
    try {
      decoder = createGatewayDecoder(gatewayCompression(url), {
        onMessage: (m) => {
          const user = readyUserOf(m);
          if (!user) return;
          latest = { user, ws };
          resolveFirst(user);
          for (const w of [...waiters]) w(user);
        },
        onError: () => {},
      });
    } catch {
      return;
    }
    decoders.add(decoder);
    ws.on("framereceived", (frame) => decoder.write(frame));
    ws.on("close", () => {
      decoder.close();
      decoders.delete(decoder);
      if (latest?.ws === ws) latest = null;
    });
  };
  const onNavigated = (frame) => {
    try {
      if (frame === page.mainFrame() && isTypingUrl(frame.url(), origin)) latest = null;
    } catch {
      // page gone
    }
  };
  page.on("websocket", onSocket);
  page.on("framenavigated", onNavigated);
  return {
    promise,
    current: () => latest?.user || null,
    next(timeoutMs) {
      if (latest?.user) return Promise.resolve(latest.user);
      return new Promise((resolve) => {
        let timer = null;
        const done = (user) => {
          clearTimeout(timer);
          waiters.delete(done);
          resolve(user);
        };
        timer = setTimeout(() => done(null), Math.max(0, timeoutMs));
        timer.unref?.();
        waiters.add(done);
      });
    },
    dispose() {
      page.off("websocket", onSocket);
      page.off("framenavigated", onNavigated);
      for (const d of decoders) d.close();
      decoders.clear();
      for (const w of [...waiters]) w(null);
    },
  };
}

export const LOGIN_WATCH_DEFAULTS = Object.freeze({ pollMs: 500, probeDelayMs: 15_000, probeIntervalMs: 20_000, probeTimeoutMs: 20_000 });

export class LoginFlow extends EventEmitter {
  constructor({ browser, onFrame, timeoutMs = config.discord.loginTimeoutMs, readyTimeoutMs = 45_000, watch = {} }) {
    super();
    this.id = crypto.randomUUID();
    this.browser = browser;
    this.onFrame = onFrame;
    this.timeoutMs = timeoutMs;
    this.readyTimeoutMs = readyTimeoutMs;
    this.watch = { ...LOGIN_WATCH_DEFAULTS, ...watch };
    this.state = "opening";
    this.screencast = null;
    this.cancelled = false;
    this.startedAt = Date.now();
    this.result = null;
    this.signal = null;
  }

  _set(state, extra = {}) {
    this.state = state;
    this.emit("status", { loginId: this.id, state, ...extra });
  }

  get origin() {
    return this.browser.origin || config.discord.origin;
  }

  /**
   * Wait until the account is logged in (see the header): { via: "url" | "ready" | "probe", user? }, or null on
   * timeout / cancel / a closed tab.
   */
  async _waitForSuccess(page, ready) {
    const deadline = Date.now() + this.timeoutMs;
    let clientPageSince = null; // when the tab arrived on a logged-in page that is not /channels/
    let clientPageUrl = null;
    let nextProbeAt = 0;
    while (Date.now() < deadline) {
      if (this.cancelled || page.isClosed()) return null;
      let url = "";
      try {
        url = page.url();
      } catch {
        return null;
      }
      if (isClientUrl(url, this.origin) && !(await landedOnLogin(page, this.origin))) {
        return { via: "url", user: ready.current() };
      }
      if (!isTypingUrl(url, this.origin) && isLoggedInClientPage(url, this.origin)) {
        const user = ready.current();
        if (user) return { via: "ready", user };
        const now = Date.now();
        if (clientPageUrl !== url) {
          clientPageUrl = url;
          clientPageSince = now;
        }
        if (now - clientPageSince >= this.watch.probeDelayMs && now >= nextProbeAt && deadline - now > this.watch.pollMs) {
          const probed = await this.browser
            .probeLoggedInIdentity({
              key: `login-probe-${this.id.slice(0, 8)}`,
              timeoutMs: Math.min(this.watch.probeTimeoutMs, deadline - now),
              watch: (p) => watchReadyUser(p, { origin: this.origin }),
            })
            .catch(() => null);
          // The probe tab came to the front while it ran: the streamed tab goes back in front.
          await Promise.resolve(page.bringToFront?.()).catch(() => {});
          if (this.cancelled) return null;
          if (probed?.id && !isTypingUrl(page.url(), this.origin)) return { via: "probe", user: probed };
          nextProbeAt = Date.now() + this.watch.probeIntervalMs;
          continue;
        }
      } else {
        clientPageUrl = null;
        clientPageSince = null;
      }
      await new Promise((r) => setTimeout(r, this.watch.pollMs));
    }
    return null;
  }

  /** Runs the whole flow; resolves { ok: true, user } or { ok: false, reason }. Never throws. */
  async run() {
    let ready = null;
    try {
      const page = await this.browser.getPage(PAGE_KEY);
      ready = watchReadyUser(page, { origin: this.origin });
      const { alreadyLoggedIn } = await this.browser.prepareLogin(PAGE_KEY);
      if (this.cancelled) return this._finish({ ok: false, reason: "cancelled" });
      let success = alreadyLoggedIn ? { via: "profile", user: null } : null;
      if (!alreadyLoggedIn) {
        this.screencast = await startScreencast({ context: this.browser.context, page, onFrame: this.onFrame });
        this._set("waiting_user");
        success = await this._waitForSuccess(page, ready);
        if (this.cancelled) return this._finish({ ok: false, reason: "cancelled" });
        if (!success) return this._finish({ ok: false, reason: "login_timeout" });
      }
      this.signal = success.via;
      llog.info("login detected", { via: success.via });
      this._set("verifying", { via: success.via });
      let user = success.user || (await ready.next(this.readyTimeoutMs));
      if (!user && !page.isClosed()) {
        // The socket may have opened before we listened (an already-logged-in profile): one reload shows a READY.
        await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
        user = await ready.next(this.readyTimeoutMs);
      }
      if (!user) return this._finish({ ok: false, reason: "identity_unavailable" });
      await this.browser.saveSessionSnapshot().catch((error) => llog.warn("session snapshot failed", { error }));
      return this._finish({ ok: true, user, via: success.via });
    } catch (error) {
      llog.error("login flow failed", { error });
      return this._finish({ ok: false, reason: this.cancelled ? "cancelled" : "login_error" });
    } finally {
      ready?.dispose();
    }
  }

  async _finish(result) {
    this.result = result;
    if (this.screencast) await this.screencast.stop().catch(() => {});
    this.screencast = null;
    await this.browser.closePage(PAGE_KEY).catch(() => {});
    this._set(result.ok ? "success" : "failed", result.ok ? { user: result.user, via: result.via } : { reason: result.reason });
    llog.info("login finished", { ok: result.ok, reason: result.reason || null, via: result.via || null });
    return result;
  }

  async input(events) {
    if (!this.screencast || this.state !== "waiting_user") throw new Error("login_not_waiting_for_input");
    return this.screencast.dispatch(events);
  }

  cancel() {
    this.cancelled = true;
  }
}
