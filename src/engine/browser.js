// Adapted from discord-servers @ 6fb48947: src/services/discord/discord-browser.js
//   launch (:742-908, minus media/call/captcha-hook branches), getPage (:1034-1104, minus pointer tracking and the
//   tab reaper), recreatePage (:1152-1172), closePage (:1174-1186), forceClose (:560-623 with the targeted process
//   kill on a close deadline), prepareLogin (:1849-1928), waitForLoginSuccess (:1931-1946), saveSessionSnapshot,
//   clickGuildInRealtimePage (:1691-1768).
// One persistent Chrome profile = the ONE account's Discord session. No pool: this app has exactly one browser.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "patchright";
import config from "../config.js";
import log from "../log.js";
import { isOperationDeadlineError, withOperationDeadline } from "../util/deadline.js";
import { isDiscordGatewayWsUrl } from "./gateway-url.js";
import { resolveLaunchArgs, STOCK_LIKE_IGNORED_DEFAULT_ARGS } from "./launch-args.js";
import { terminateOwnedBrowserProcesses } from "./owned-processes.js";
import { reclaimStaleProfileLock } from "./profile-lock.js";

const blog = log.child("[browser]");

export class DiscordBrowser extends EventEmitter {
  constructor({
    userDataDir = config.profileDir,
    headless = config.browser.headless,
    channel = config.browser.channel,
    executablePath = config.browser.executablePath,
    origin = config.discord.origin,
    windowSize = { width: config.browser.windowWidth, height: config.browser.windowHeight },
  } = {}) {
    super();
    this.userDataDir = userDataDir;
    this.headless = headless;
    this.channel = channel;
    this.executablePath = executablePath;
    this.origin = origin;
    this.windowSize = windowSize;
    this.context = null;
    this.pages = new Map();
    this.launchedAt = null;
    this._launching = null;
    this._closing = null;
    this._realtimePageLock = Promise.resolve();
  }

  get isLaunched() {
    return Boolean(this.context);
  }

  /** Where the realtime tab is (its path only: /channels/@me = the DM home), for the health panel and tests. */
  realtimePath(pageKey = "realtime") {
    const page = this.pages.get(pageKey);
    if (!page || page.isClosed()) return null;
    try {
      return new URL(page.url()).pathname;
    } catch {
      return null;
    }
  }

  async launch() {
    if (this.context) return this.context;
    if (this._closing) await this._closing.catch(() => {});
    if (this._launching) return this._launching;
    this._launching = (async () => {
      fs.mkdirSync(this.userDataDir, { recursive: true, mode: 0o700 });
      if (!this._orphansChecked) {
        // A Chrome left over from a crashed run still holds this profile: end it (only processes started with this
        // exact --user-data-dir, matched by pid + start time).
        this._orphansChecked = true;
        const result = await terminateOwnedBrowserProcesses(this.userDataDir, { graceMs: 3000 }).catch(() => null);
        if (result?.terminated?.length) blog.warn("ended an orphaned Chrome holding the profile", result);
      }
      // B2: a Chrome that was killed (container stop / recreate before 2026-11-24, a crash) leaves its profile lock;
      // a lock naming another hostname makes Chrome refuse the profile for good. Removed only when no Chrome of ours
      // uses the profile.
      const lock = await reclaimStaleProfileLock(this.userDataDir, { allowForeignHost: config.browser.reclaimForeignLock }).catch(
        (error) => ({ reclaimed: false, reason: "check_failed", error: error?.message })
      );
      if (lock.reclaimed) blog.warn("removed a stale Chrome profile lock (Chrome was not shut down cleanly last time)", lock);
      else if (lock.reason === "foreign_host") {
        blog.error("the Chrome profile is locked by another host; not starting Chrome on it", lock);
        throw Object.assign(new Error("profile_locked_by_other_host"), { code: "profile_locked_by_other_host" });
      } else if (lock.reason !== "no_lock") blog.warn("Chrome profile lock left in place", lock);
      const options = {
        headless: this.headless,
        chromiumSandbox: config.browser.sandbox,
        // Our own shutdown closes Chrome (src/main.js -> app.close -> session.shutdown). Patchright's default
        // SIGTERM / SIGINT handlers would close it concurrently and race the session's restart logic (B2).
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        // Chrome gets a minimal environment: never the DB URL, the secret key or AI keys (review #4).
        env: chromeEnv(),
        // viewport null: the page follows the window size (upstream); the window size is pinned because under Xvfb
        // there is no window manager to honour --start-maximized.
        viewport: null,
        args: resolveLaunchArgs(true, { windowSize: this.windowSize }),
      };
      if (config.testMode) {
        // TEST ONLY (the fake Discord listens on 127.0.0.1): Patchright injects init scripts by fulfilling the
        // document, which leaves the page without a "local" address space, so Chrome's Local Network Access check
        // refuses its websocket to 127.0.0.1. Real Discord is public: production never needs this. Chrome keeps
        // only the last --disable-features switch, so Patchright's own list is re-sent with the extra feature.
        const patchrightDefault = STOCK_LIKE_IGNORED_DEFAULT_ARGS.find((a) => a.startsWith("--disable-features="));
        if (patchrightDefault) {
          options.ignoreDefaultArgs = [patchrightDefault];
          options.args.push(`${patchrightDefault},LocalNetworkAccessChecks`);
        }
      }
      if (this.executablePath) options.executablePath = this.executablePath;
      else if (this.channel && this.channel !== "chromium") options.channel = this.channel;
      const context = await chromium.launchPersistentContext(this.userDataDir, options);
      this.context = context;
      this.launchedAt = Date.now();
      const initial = context.pages()[0] || (await context.newPage());
      this.pages.set("default", initial);
      // Tabs we did not open (e.g. a link clicked on Discord's login page opens Terms / Download) are closed
      // (review #18): only our keyed tabs live in this profile.
      context.on("page", (page) => {
        setTimeout(() => {
          if (!page.isClosed() && ![...this.pages.values()].includes(page)) page.close().catch(() => {});
        }, 3000).unref?.();
      });
      context.on("close", () => {
        if (this.context !== context) return;
        blog.warn("context closed");
        this.context = null;
        this.pages.clear();
        this.emit("closed");
      });
      blog.info("launched", { headless: this.headless, channel: options.channel || "bundled" });
      return context;
    })();
    try {
      return await this._launching;
    } finally {
      this._launching = null;
    }
  }

  async getPage(key = "default") {
    if (!this.context) await this.launch();
    let page = this.pages.get(key);
    if (page && !page.isClosed()) return page;
    page = await this.context.newPage();
    this.pages.set(key, page);
    page.once("close", () => {
      if (this.pages.get(key) === page) this.pages.delete(key);
    });
    // The launch's about:blank tab goes away once a real tab exists (upstream getPage).
    if (key !== "default") {
      const blank = this.pages.get("default");
      if (blank && !blank.isClosed()) {
        this.pages.delete("default");
        await blank.close().catch(() => {});
      }
    }
    return page;
  }

  async recreatePage(key) {
    const old = this.pages.get(key);
    this.pages.delete(key);
    // The new tab first, then the old one goes: never zero tabs (see closePage).
    const page = await this.getPage(key);
    if (old && !old.isClosed() && old !== page) await old.close().catch(() => {});
    return page;
  }

  async closePage(key) {
    const page = this.pages.get(key);
    this.pages.delete(key);
    if (!page || page.isClosed()) return;
    // A HEADFUL Chrome quits when its last tab closes (seen in the container 2026-11-24: after a login the login tab
    // was the only one, Chrome exited and the realtime start failed with "Failed to open a new tab"). Keep a blank tab.
    const others = this.context ? this.context.pages().filter((p) => p !== page && !p.isClosed()) : [];
    if (this.context && others.length === 0) {
      const blank = await this.context.newPage().catch(() => null);
      if (blank) this.pages.set("default", blank);
    }
    await page.close().catch(() => {});
  }

  async close() {
    if (this._closing) return this._closing;
    // A launch still in flight finishes first (bounded), then that Chrome is closed too: never one left behind to
    // be SIGKILLed at exit (review 2026-11-24: a stop a few seconds after boot).
    if (!this.context && this._launching) {
      await Promise.race([this._launching.catch(() => null), new Promise((r) => setTimeout(r, 10_000).unref?.())]);
    }
    const context = this.context;
    this.context = null;
    this.pages.clear();
    if (!context) return undefined;
    this._closing = (async () => {
      try {
        await withOperationDeadline(() => context.close(), { timeoutMs: 8000, label: "browser_close" });
        blog.info("closed");
      } catch (error) {
        if (isOperationDeadlineError(error)) {
          const result = await terminateOwnedBrowserProcesses(this.userDataDir, { graceMs: 2000 }).catch((e) => ({
            error: e?.message,
          }));
          blog.warn("close deadline exceeded; killed owned processes", result);
        } else {
          blog.warn("close failed", { error });
        }
      }
    })().finally(() => {
      this._closing = null;
    });
    return this._closing;
  }

  /**
   * Prepare a login on `key`: a valid persistent profile lands on /channels/ (already logged in); otherwise the page
   * is left on the login form. Upstream prepareLogin minus the session.json/storageState fallbacks (this app's profile
   * is the only session store).
   */
  async prepareLogin(key = "login") {
    const page = await this.getPage(key);
    // Logged in = the client opens its gateway socket (it only does with a token); logged out = it routes to /login.
    // (A URL check alone is racy: a slow client still shows /channels/@me before its router redirects.)
    let onSocket;
    const gatewaySeen = new Promise((resolve) => {
      onSocket = (ws) => {
        if (isDiscordGatewayWsUrl(ws.url())) resolve("gateway");
      };
      page.on("websocket", onSocket);
    });
    try {
      await page.goto(`${this.origin}/channels/@me`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      const outcome = await Promise.race([
        gatewaySeen,
        page
          .waitForURL((url) => isLoginUrl(String(url), this.origin), { timeout: 25_000 })
          .then(() => "login")
          .catch(() => "timeout"),
      ]);
      if (outcome === "gateway" && !isLoginUrl(page.url(), this.origin)) return { alreadyLoggedIn: true, page };
    } finally {
      page.off("websocket", onSocket);
    }
    if (!isLoginUrl(page.url(), this.origin)) {
      // Like upstream's restricted path: ask Discord to come back to the client after the login (B1).
      await page.goto(`${this.origin}/login?redirect_to=%2Fchannels%2F%40me`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    }
    return { alreadyLoggedIn: false, page };
  }

  /**
   * B1: is an account logged in in this profile right now? Opens a separate tab (`key`) on the client and waits for
   * its gateway READY (the user) or a redirect to the login page (no account). Upstream getLoggedInIdentity did the
   * same in a never-streamed probe tab. Resolves the READY user or null; the tab is always closed again.
   */
  async probeLoggedInIdentity({ key = "login-probe", timeoutMs = 20_000, watch } = {}) {
    let page = null;
    let ready = null;
    try {
      page = await this.getPage(key);
      ready = watch(page);
      await page.goto(`${this.origin}/channels/@me`, { waitUntil: "domcontentloaded", timeout: Math.min(timeoutMs, 30_000) }).catch(() => {});
      const onLogin = page
        .waitForURL((url) => isLoginUrl(String(url), this.origin), { timeout: timeoutMs })
        .then(() => null)
        .catch(() => null);
      const user = await Promise.race([ready.next(timeoutMs), onLogin]);
      return user && !isLoginUrl(page.url(), this.origin) ? user : null;
    } catch {
      return null;
    } finally {
      ready?.dispose();
      await this.closePage(key).catch(() => {});
    }
  }

  /** Resolves true once the page reaches the logged-in client (/channels/...), false on timeout. */
  async waitForLoginSuccess(key = "login", timeoutMs = config.discord.loginTimeoutMs, isCancelled = () => false) {
    const page = await this.getPage(key);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (isCancelled()) return false;
      if (page.isClosed()) return false;
      if (isClientUrl(page.url(), this.origin) && !(await landedOnLogin(page, this.origin))) return true;
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  }

  /** The profile's cookies as session.json (kept for diagnostics / manual restore; chmod 600). */
  async saveSessionSnapshot() {
    if (!this.context) return;
    const cookies = await this.context.cookies();
    const file = path.join(this.userDataDir, "session.json");
    fs.writeFileSync(file, JSON.stringify(cookies), { mode: 0o600 });
  }

  _withRealtimePageLock(fn) {
    const run = this._realtimePageLock.catch(() => {}).then(fn);
    this._realtimePageLock = run.catch(() => {});
    return run;
  }

  /**
   * Click a server in the realtime tab's server bar, like a person opening it (Discord only streams a big server's
   * messages to a session that opened it). Upstream clickGuildInRealtimePage, unchanged selectors.
   */
  async clickGuildInRealtimePage(serverId, { pageKey = "realtime", maxScrollSteps = 60 } = {}) {
    const guildId = String(serverId || "");
    if (!/^\d+$/.test(guildId)) return { clicked: false, reason: "invalid_server_id" };
    return this._withRealtimePageLock(async () => {
      const page = this.pages.get(pageKey);
      if (!page || page.isClosed()) return { clicked: false, reason: "realtime_page_unavailable" };
      await page
        .waitForSelector('[data-list-id="guildsnav"], [aria-label="Servers"], nav[aria-label="Servers"]', {
          timeout: 5000,
        })
        .catch(() => {});
      for (let step = 0; step <= maxScrollSteps; step += 1) {
        if (page.isClosed()) return { clicked: false, reason: "realtime_page_replaced" };
        const result = await page.evaluate(
          ({ targetGuildId, scrollStep }) => {
            const scroller =
              document.querySelector('[data-list-id="guildsnav"]') ||
              document.querySelector('[class*="guildsnav"]') ||
              document.querySelector('[aria-label="Servers"]') ||
              document.querySelector('nav[aria-label="Servers"]');
            if (!scroller) return { clicked: false, done: true, reason: "guild_sidebar_not_found" };
            const selectors = [
              '[data-list-item-id^="guildsnav"]',
              '[data-list-item-id*="guildsnav"]',
              'nav[aria-label="Servers"] [role="treeitem"]',
              '[aria-label="Servers"] [role="treeitem"]',
              '[aria-label="Servers"] [data-list-item-id]',
            ];
            const nodes = selectors.flatMap((selector) => Array.from(scroller.querySelectorAll(selector)));
            const match = nodes.find((element) => {
              const anchor = element.querySelector('a[href*="/channels/"]') || element.closest('a[href*="/channels/"]');
              const href = anchor?.getAttribute("href") || "";
              const raw = element.getAttribute("data-list-item-id") || anchor?.getAttribute("data-list-item-id") || "";
              const hrefId = href.match(/\/channels\/(\d+)/)?.[1];
              const listId = raw.match(/guildsnav(?:___|_)(\d+)/)?.[1];
              return hrefId === targetGuildId || listId === targetGuildId;
            });
            if (match) {
              const anchor = match.querySelector('a[href*="/channels/"]') || match.closest('a[href*="/channels/"]');
              const clickable = anchor || match;
              clickable.scrollIntoView?.({ block: "center", inline: "nearest" });
              clickable.click();
              return { clicked: true, done: true, reason: null };
            }
            const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
            const currentTop = Number(scroller.scrollTop || 0);
            const nextTop =
              scrollStep === 0 ? 0 : Math.min(maxTop, currentTop + Math.max(1, scroller.clientHeight * 0.8));
            if (scrollStep > 0 && (currentTop >= maxTop || nextTop === currentTop)) {
              return { clicked: false, done: true, reason: "guild_not_found" };
            }
            if (typeof scroller.scrollTo === "function") scroller.scrollTo({ top: nextTop, behavior: "instant" });
            else scroller.scrollTop = nextTop;
            return { clicked: false, done: false, reason: null };
          },
          { targetGuildId: guildId, scrollStep: step }
        );
        if (result?.clicked) {
          await page.waitForTimeout(250);
          return { clicked: true, serverId: guildId };
        }
        if (result?.done) return { clicked: false, reason: result.reason || "guild_not_found" };
        await page.waitForTimeout(100);
      }
      return { clicked: false, reason: "guild_scroll_limit_reached" };
    });
  }

  /**
   * 0.3.0: back to the Direct Messages home after a big server was opened, like a person clicking the Discord logo at
   * the top of the server bar. An in-app navigation (never a reload: a reload is a new gateway session and loses the
   * subscription). The home page shows no channel, so the client has nothing to mark as read there, and a later
   * reload of the tab (gateway recovery) reopens the home page instead of that server's channel.
   */
  async returnHomeInRealtimePage({ pageKey = "realtime" } = {}) {
    return this._withRealtimePageLock(async () => {
      const page = this.pages.get(pageKey);
      if (!page || page.isClosed()) return { clicked: false, reason: "realtime_page_unavailable" };
      if (isHomeUrl(page.url(), this.origin)) return { clicked: false, reason: "already_home" };
      const result = await page.evaluate(() => {
        const home =
          document.querySelector('[data-list-item-id="guildsnav___home"]') ||
          document.querySelector('nav[aria-label="Servers"] [aria-label="Direct Messages"]') ||
          document.querySelector('[aria-label="Direct Messages"][role="treeitem"]');
        if (!home) return { clicked: false, reason: "home_button_not_found" };
        const anchor = home.querySelector('a[href^="/channels/@me"]') || home.closest('a[href^="/channels/@me"]');
        // review 2026-11-27 (INFERRED from the client's behaviour, unverified on a real account): when a DM was opened
        // in this tab before, the home button goes back to THAT DM, which would mark it read. Solo never opens a DM,
        // so this should not happen; if it does, the tab stays where it is (the 0.2.0 behaviour) instead.
        if (/^\/channels\/@me\/\d+/.test(anchor?.getAttribute("href") || "")) return { clicked: false, reason: "home_is_a_dm" };
        const clickable = anchor || home;
        clickable.scrollIntoView?.({ block: "center", inline: "nearest" });
        clickable.click();
        return { clicked: true, reason: null };
      });
      if (result?.clicked) await page.waitForTimeout(250);
      return { ...(result || { clicked: false, reason: "no_answer" }), afterUrl: page.url() };
    });
  }
}

/** The Direct Messages home (/channels/@me, the Friends list: no channel open). */
export function isHomeUrl(url, origin = config.discord.origin) {
  return typeof url === "string" && /^\/channels\/@me\/?$/.test(url.startsWith(origin) ? url.slice(origin.length).split(/[?#]/)[0] : "");
}

const CHROME_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "TZ",
  "DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "DBUS_SESSION_BUS_ADDRESS",
  "FONTCONFIG_PATH",
  "TMPDIR",
];

export function chromeEnv(source = process.env) {
  const env = {};
  for (const key of CHROME_ENV_KEYS) if (source[key] !== undefined) env[key] = source[key];
  return env;
}

export function isClientUrl(url, origin = config.discord.origin) {
  return typeof url === "string" && url.startsWith(`${origin}/channels/`);
}

export function isLoginUrl(url, origin = config.discord.origin) {
  return typeof url === "string" && url.startsWith(`${origin}/login`);
}

/**
 * B1: Discord's sign-in / sign-up pages (/login, /register, /reset with any sub-path, query or hash), on the Discord
 * origin or any discord.com subdomain: the pages a person types on during a login (an e-mail, a password, a 2FA code,
 * a new password). A login is never declared done while the login tab is on one of them, whatever it receives.
 * Same rule as the main app's adminLoginMayProbe (discord-servers questlogin-20261124, DISCORD_TYPING_PAGE).
 * INFERRED (not verified live): Discord's captcha, 2FA and account-chooser steps stay on /login.
 */
const TYPING_PATH = /^\/(?:login|register|reset)(?:[/?#]|$)/i;
export function isTypingUrl(url, origin = config.discord.origin) {
  let parsed;
  try {
    parsed = new URL(String(url || ""));
  } catch {
    return true; // unreadable: assume the person may be typing
  }
  if (!isDiscordPageHost(parsed, origin)) return false;
  return TYPING_PATH.test(`${parsed.pathname}${parsed.search}${parsed.hash}`);
}

function isDiscordPageHost(parsed, origin) {
  let own;
  try {
    own = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  if (parsed.host === own.host) return true;
  const host = parsed.hostname.toLowerCase();
  return host === "discord.com" || host.endsWith(".discord.com");
}

/**
 * B1: a page of the logged-in web client that is not /channels/ (Discord landed a real login on /quest-home on
 * 2026-11-23; also its shop, discovery, store...): on the Discord origin, not a sign-in / sign-up page.
 */
export function isLoggedInClientPage(url, origin = config.discord.origin) {
  let parsed;
  try {
    parsed = new URL(String(url || ""));
  } catch {
    return false;
  }
  if (!isDiscordPageHost(parsed, origin)) return false;
  return !isTypingUrl(url, origin);
}

/** The client's router sends a logged-out page to /login a beat after load (upstream: wait up to 1.5 s). */
export async function landedOnLogin(page, origin = config.discord.origin, waitMs = 1500) {
  if (isLoginUrl(page.url(), origin)) return true;
  return page
    .waitForURL((url) => isLoginUrl(String(url), origin), { timeout: waitMs })
    .then(() => true)
    .catch(() => false);
}
