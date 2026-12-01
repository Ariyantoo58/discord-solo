// Regression tests for the 6 blockers of FIXLIST-2026-11-24 (pure / mocked: no Chrome, no DB, no network).
// Each describe block names its blocker. Cases named "REGRESSION" fail on 2b3d52f and pass on the fix; the others are
// guards (edge cases that must keep holding).
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DiscordBrowser } from "../../src/engine/browser.js";
import { GatewayTap } from "../../src/engine/gateway-tap.js";
import { LoginFlow } from "../../src/engine/login-flow.js";
import { DiscordReader } from "../../src/engine/reader.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ORIGIN = "https://discord.com";
const GATEWAY = "wss://gateway.discord.gg/?encoding=json&v=9"; // no compression: plain JSON text frames

async function waitUntil(fn, { timeoutMs = 5000, everyMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(everyMs);
  }
  return false;
}

/** A Playwright-like page: url(), navigation events, websockets with text frames, waitForURL. */
class MockPage extends EventEmitter {
  constructor(url = "about:blank") {
    super();
    this._url = url;
    this.closed = false;
    this.frame = { url: () => this._url };
    this.network = "up"; // up | down (navigations throw net::ERR_CONNECTION_REFUSED)
    this.onNavigated = null; // (url) => void, e.g. open a gateway socket like the client does
    this.navigations = 0;
  }
  url() {
    return this._url;
  }
  mainFrame() {
    return this.frame;
  }
  isClosed() {
    return this.closed;
  }
  navigate(url) {
    this._url = url;
    this.emit("framenavigated", this.frame);
  }
  async _load(url) {
    this.navigations += 1;
    if (this.network === "down") throw new Error(`page.goto: net::ERR_CONNECTION_REFUSED at ${url}`);
    this.navigate(url);
    setTimeout(() => this.onNavigated?.(url), 5);
    return null;
  }
  goto(url) {
    return this._load(url);
  }
  reload() {
    return this._load(this._url);
  }
  async waitForURL(predicate, { timeout = 1000 } = {}) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (predicate(new URL(this._url))) return;
      await sleep(10);
    }
    throw new Error("waitForURL: Timeout");
  }
  async evaluate() {
    return 2;
  }
  async exposeFunction() {}
  async addInitScript() {}
  async bringToFront() {}
  async close() {
    this.closed = true;
    this.emit("close");
  }
  /** A gateway socket that sends READY for `userId`; returns it (emit "close" on it to end it). */
  openGateway(userId = "42") {
    const ws = new EventEmitter();
    ws.url = () => GATEWAY;
    this.emit("websocket", ws);
    setTimeout(() => {
      ws.emit("framereceived", { payload: JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } }) });
      ws.emit("framereceived", { payload: JSON.stringify({ op: 0, t: "READY", s: 1, d: { user: { id: userId, username: "fake" }, guilds: [] } }) });
    }, 5);
    return ws;
  }
}

function mockLoginBrowser(page) {
  const browser = {
    origin: ORIGIN,
    pages: new Map([["login", page]]),
    context: { newCDPSession: async () => ({ send: async () => ({}), on() {}, off() {}, detach: async () => {} }) },
    getPage: async () => page,
    prepareLogin: async () => {
      page.navigate(`${ORIGIN}/login?redirect_to=%2Fchannels%2F%40me`);
      return { alreadyLoggedIn: false, page };
    },
    closePage: async () => {},
    saveSessionSnapshot: async () => {},
    probes: 0,
    probeResult: null,
    probeLoggedInIdentity: async () => {
      browser.probes += 1;
      return browser.probeResult;
    },
  };
  // 2b3d52f's LoginFlow waits through the browser's own method: give it the real one.
  browser.waitForLoginSuccess = DiscordBrowser.prototype.waitForLoginSuccess.bind(browser);
  return browser;
}

describe("B1: a finished login that lands outside /channels/ (Quests) is detected", () => {
  const fast = { pollMs: 20, probeDelayMs: 300, probeIntervalMs: 300, probeTimeoutMs: 200 };

  it("REGRESSION: login -> Discord lands on /quest-home with its own gateway READY = success, not a timeout", async () => {
    const page = new MockPage();
    const browser = mockLoginBrowser(page);
    const flow = new LoginFlow({ browser, onFrame: () => {}, timeoutMs: 3000, readyTimeoutMs: 500, watch: fast });
    const run = flow.run();
    await waitUntil(() => flow.state === "waiting_user");
    // The person finishes the login; Discord ignores redirect_to and opens its Quests page (2026-11-23).
    page.navigate(`${ORIGIN}/quest-home`);
    page.openGateway("42");
    const result = await run;
    expect(result).toMatchObject({ ok: true, user: { id: "42" } });
    expect(flow.signal).toBe("ready");
  });

  it("never succeeds while the page is on a sign-in page, even with a READY there (2FA / captcha / account switch)", async () => {
    const page = new MockPage();
    const browser = mockLoginBrowser(page);
    const flow = new LoginFlow({ browser, onFrame: () => {}, timeoutMs: 1500, readyTimeoutMs: 300, watch: fast });
    const run = flow.run();
    await waitUntil(() => flow.state === "waiting_user");
    page.openGateway("42"); // a READY while still on /login
    await sleep(400);
    expect(flow.state).toBe("waiting_user");
    page.navigate(`${ORIGIN}/register`);
    await sleep(200);
    expect(flow.state).toBe("waiting_user");
    page.navigate(`${ORIGIN}/channels/@me`); // the client: the URL rule
    page.openGateway("42");
    const result = await run;
    expect(result.ok).toBe(true);
  });

  it("a READY whose socket already closed does not count; the probe tab decides", async () => {
    const page = new MockPage();
    const browser = mockLoginBrowser(page);
    const flow = new LoginFlow({ browser, onFrame: () => {}, timeoutMs: 1500, readyTimeoutMs: 300, watch: fast });
    const run = flow.run();
    await waitUntil(() => flow.state === "waiting_user");
    const ws = page.openGateway("42");
    await sleep(50);
    ws.emit("close");
    page.navigate(`${ORIGIN}/quest-home`);
    const result = await run;
    expect(result).toMatchObject({ ok: false, reason: "login_timeout" });
    expect(browser.probes).toBeGreaterThan(0); // it asked a separate tab instead
  });

  it("a logged-in page whose own tab opens no gateway is confirmed by the probe tab", async () => {
    const page = new MockPage();
    const browser = mockLoginBrowser(page);
    browser.probeResult = { id: "42", username: "fake" };
    const flow = new LoginFlow({ browser, onFrame: () => {}, timeoutMs: 3000, readyTimeoutMs: 300, watch: fast });
    const run = flow.run();
    await waitUntil(() => flow.state === "waiting_user");
    page.navigate(`${ORIGIN}/shop`);
    const result = await run;
    expect(result).toMatchObject({ ok: true, user: { id: "42" } });
    expect(flow.signal).toBe("probe");
  });
});

describe("B2: a stale Chrome profile lock is removed only when it is safe", async () => {
  const { reclaimStaleProfileLock, parseLockTarget } = await import("../../src/engine/profile-lock.js").catch(() => ({}));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "solo-lock-"));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = (name, lockTarget) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    if (lockTarget) {
      fs.symlinkSync(lockTarget, path.join(dir, "SingletonLock"));
      fs.symlinkSync("/tmp/.com.google.Chrome.x/SingletonSocket", path.join(dir, "SingletonSocket"));
      fs.symlinkSync("1234567890", path.join(dir, "SingletonCookie"));
    }
    return dir;
  };
  const none = async () => [];
  // existsSync follows the link (its target never exists here): look at the link itself.
  const linkExists = (p) => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };

  it("REGRESSION: a lock of another hostname (a recreated container) is removed when no Chrome of ours runs", async () => {
    expect(typeof reclaimStaleProfileLock).toBe("function");
    const dir = profile("foreign", "0123456789ab-45");
    const r = await reclaimStaleProfileLock(dir, { hostname: "discord-solo", procRoot: root, allowForeignHost: true, listOwned: none });
    expect(r).toMatchObject({ reclaimed: true, owner: { hostname: "0123456789ab", pid: 45 } });
    expect(fs.readdirSync(dir).filter((f) => f.startsWith("Singleton"))).toEqual([]);
  });

  it("same hostname + dead pid: removed; foreign host without the container switch: kept", async () => {
    const same = profile("same", "discord-solo-999999");
    expect((await reclaimStaleProfileLock(same, { hostname: "discord-solo", procRoot: root, listOwned: none })).reclaimed).toBe(true);
    const foreign = profile("foreign2", "otherhost-12");
    const kept = await reclaimStaleProfileLock(foreign, { hostname: "discord-solo", procRoot: root, allowForeignHost: false, listOwned: none });
    expect(kept).toMatchObject({ reclaimed: false, reason: "foreign_host" });
    expect(linkExists(path.join(foreign, "SingletonLock"))).toBe(true);
  });

  it("never touches a profile a Chrome of ours is using, nor a non-symlink, nor an empty profile", async () => {
    const live = profile("live", "discord-solo-77");
    const inUse = await reclaimStaleProfileLock(live, { hostname: "discord-solo", procRoot: root, allowForeignHost: true, listOwned: async () => [{ pid: 77 }] });
    expect(inUse).toMatchObject({ reclaimed: false, reason: "profile_in_use" });
    expect(linkExists(path.join(live, "SingletonLock"))).toBe(true);
    const odd = profile("odd");
    fs.writeFileSync(path.join(odd, "SingletonLock"), "not a link");
    expect((await reclaimStaleProfileLock(odd, { hostname: "x", allowForeignHost: true, listOwned: none })).reason).toBe("not_a_symlink");
    expect(fs.existsSync(path.join(odd, "SingletonLock"))).toBe(true);
    expect((await reclaimStaleProfileLock(profile("empty"), { listOwned: none })).reason).toBe("no_lock");
    expect(parseLockTarget("my-host-name-123")).toEqual({ hostname: "my-host-name", pid: 123 });
    expect(parseLockTarget("garbage")).toBeNull();
  });
});

describe("B3: a long outage does not park the live monitor for good", () => {
  const timings = {
    safetyNetMs: 60,
    firstConnectMs: 200,
    afterReloadMs: 150,
    afterRecreateMs: 150,
    offlineBackoffMs: [40, 80, 120],
    restartBackoffMs: [10, 20, 30],
    reloadTimeoutMs: 200,
    livenessTimeoutMs: 100,
    watchdogEveryMs: 1000,
    unhealthyMaxMs: 60_000,
    maxReloadAttempts: 2,
    maxRecreateAttempts: 1,
  };

  function tapWithMockPage() {
    let page = new MockPage();
    const browser = {
      isLaunched: true,
      getPage: async () => page,
      recreatePage: async () => {
        const old = page;
        page = new MockPage();
        page.network = old.network;
        page.onNavigated = old.onNavigated;
        return page;
      },
      closePage: async () => {},
      _withRealtimePageLock: (fn) => fn(),
    };
    const net = { state: "up" };
    // Never a real TCP connect from a unit test: "can this machine reach Discord" follows the mock network.
    const tap = new GatewayTap({ browser, origin: ORIGIN, timings, reachable: async () => net.state === "up" });
    const wire = (p) => {
      p.network = net.state;
      p.onNavigated = (url) => {
        if (net.state === "up" && url.startsWith(`${ORIGIN}/channels/`)) p.openGateway("42");
      };
    };
    wire(page);
    const setNetwork = (state) => {
      net.state = state;
      wire(page);
    };
    return { tap, setNetwork, current: () => page };
  }

  it("REGRESSION: Discord unreachable far longer than the reload / recreate breaker -> it reconnects by itself", async () => {
    const { tap, setNetwork, current } = tapWithMockPage();
    const phases = [];
    tap.on("phase", ({ phase }) => phases.push(phase));
    await tap.start();
    expect(await waitUntil(() => tap.phase === "connected")).toBe(true);
    // The internet drops: the gateway socket dies, every navigation fails from now on.
    setNetwork("down");
    expect(current().listenerCount("websocket")).toBeGreaterThan(0);
    tap._ws.current.emit("close");
    // ~3 s down: the 2b3d52f breaker (2 reloads + 1 recreate here) parks in "failed" within ~0.5 s and stays there.
    await sleep(3000);
    expect(tap.phase).not.toBe("failed");
    expect(tap.phase).toBe("offline");
    setNetwork("up");
    expect(await waitUntil(() => tap.phase === "connected", { timeoutMs: 4000 })).toBe(true);
    expect(tap.stats.recreates).toBe(0); // a network outage never escalates to tab recreates
    expect(phases).toContain("offline");
    expect(phases).not.toContain("failed");
    await tap.stop();
  });
});

/** A page whose evaluate() answers like Discord's REST would (scripted), for the in-page reader. */
function scriptedReaderPage(answers) {
  const calls = [];
  return {
    calls,
    isClosed: () => false,
    async evaluate(_fn, args) {
      calls.push(args.url);
      const next = answers.length > 1 ? answers.shift() : answers[0];
      return typeof next === "function" ? next(args) : next;
    },
  };
}
const json = (status, body) => ({ status, text: JSON.stringify(body), headers: { "content-type": "application/json" } });
const html = (status) => ({ status, text: "<!DOCTYPE html><html><body>Sorry, you have been blocked</body></html>", headers: { "content-type": "text/html" } });
const fastPacing = { minIntervalMs: 0, jitterMs: 0, pauseEvery: 0, pauseMinMs: 0, pauseMaxMs: 0, timeoutMs: 1000, maxRetries: 2, maxConsecutive403: 5 };
const readerFor = (page) =>
  new DiscordReader({ getPage: async () => page, getToken: () => "tok", getClientHeaders: () => ({ "x-super-properties": "e30=" }), origin: ORIGIN, pacing: fastPacing });

describe("B6: Discord refusing the ACCOUNT stops every read at once", () => {
  for (const [name, answer, code] of [
    ["403 40002 (verify your account)", json(403, { message: "You need to verify your account in order to perform this action.", code: 40002 }), "account_restricted"],
    ["403 40001", json(403, { message: "Unauthorized", code: 40001 }), "account_restricted"],
    ["403 40003", json(403, { message: "You are opening direct messages too fast.", code: 40003 }), "account_restricted"],
    ["a 403 that is not Discord JSON (Cloudflare block page)", html(403), "account_restricted"],
    ["a captcha demand", json(400, { captcha_key: ["captcha-required"], captcha_sitekey: "x", captcha_service: "hcaptcha" }), "captcha_required"],
    ["a 429 that is not Discord JSON (Cloudflare 1015)", html(429), "ip_rate_limited"],
  ]) {
    it(`REGRESSION: ${name} -> ${code}, and no further request is sent`, async () => {
      const page = scriptedReaderPage([json(200, []), answer, json(200, [])]);
      const reader = readerFor(page);
      const flagged = [];
      reader.onAccountFlag = (b) => flagged.push(b);
      expect((await reader.get("/channels/1/messages", { limit: 100 })).status).toBe(200);
      await expect(reader.get("/channels/2/messages", { limit: 100 })).rejects.toMatchObject({ code });
      expect(flagged).toHaveLength(1);
      expect(reader.blocked).toMatchObject({ code });
      const sent = page.calls.length;
      await expect(reader.get("/channels/3/messages", { limit: 100 })).rejects.toMatchObject({ code });
      expect(page.calls.length).toBe(sent); // blocked: nothing went out
      reader.clearBlock();
      expect((await reader.get("/channels/3/messages", { limit: 100 })).status).toBe(200);
    });
  }

  it("REGRESSION: 5 plain 403s in a row (different channels) = account_restricted; a no-access channel alone is fine", async () => {
    const forbidden = json(403, { message: "Missing Access", code: 50001 });
    const page = scriptedReaderPage([forbidden, forbidden, json(200, []), forbidden, forbidden, forbidden, forbidden, forbidden]);
    const reader = readerFor(page);
    for (let i = 0; i < 2; i += 1) expect((await reader.get(`/channels/${10 + i}/messages`)).status).toBe(403);
    expect((await reader.get("/channels/20/messages")).status).toBe(200); // resets the run
    for (let i = 0; i < 4; i += 1) expect((await reader.get(`/channels/${30 + i}/messages`)).status).toBe(403);
    await expect(reader.get("/channels/40/messages")).rejects.toMatchObject({ code: "account_restricted", detail: "consecutive_403" });
  });

  it("a 429 with retry_after is waited out (rate limits respected), then the read succeeds", async () => {
    const page = scriptedReaderPage([json(429, { message: "You are being rate limited.", retry_after: 0.4, global: false }), json(200, [{ id: "1" }])]);
    const reader = readerFor(page);
    const t0 = Date.now();
    const res = await reader.get("/channels/1/messages", { limit: 100 });
    expect(res.status).toBe(200);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(400);
    expect(reader.blocked).toBeNull();
  });
});

describe("B6: the export defaults to a small scope; more is an explicit choice", async () => {
  const runner = await import("../../src/export/runner.js");
  it("defaults to the first batch per DM and supports an explicit recent window", () => {
    expect(typeof runner.validateOptions).toBe("function");
    const now = Date.parse("2026-11-24T10:00:00Z");
    const o = runner.validateOptions({}, { now });
    expect(o).toMatchObject({ scope: "latest", servers: "none", guildIds: [], includeDms: true });
    expect(o.from).toBeUndefined();
    expect(runner.validateOptions({ scope: "recent" }, { now })).toMatchObject({
      days: 7,
      from: new Date(now - 7 * 86_400_000).toISOString(),
    });
  });
  it("full history and all servers need confirm: true; a selection needs at least one server", () => {
    expect(() => runner.validateOptions({ scope: "all" })).toThrow(/confirm_required/);
    expect(() => runner.validateOptions({ servers: "all" })).toThrow(/confirm_required/);
    expect(() => runner.validateOptions({ servers: "selected", guildIds: [] })).toThrow(/no_servers_selected/);
    expect(() => runner.validateOptions({ includeDms: false })).toThrow(/nothing_selected/);
    expect(runner.validateOptions({ scope: "all", servers: "all", confirm: true })).toMatchObject({ scope: "all", servers: "all", confirmed: true });
    expect(runner.validateOptions({ servers: "selected", guildIds: ["5", "x", "5"] }).guildIds).toEqual(["5"]);
  });
});

describe("B5: the app answers only on its own address, with a readable explanation", async () => {
  const mw = await import("../../src/http/middleware.js");
  it("REGRESSION: host check + a self-contained help page naming the address and the same-port SSH tunnel", () => {
    expect(typeof mw.hostAllowed).toBe("function");
    const origins = ["http://127.0.0.1:18610", "http://localhost:18610"];
    expect(mw.hostAllowed("127.0.0.1:18610", origins)).toBe(true);
    expect(mw.hostAllowed("localhost:18610", origins)).toBe(true);
    expect(mw.hostAllowed("localhost:9000", origins)).toBe(false);
    expect(mw.hostAllowed("192.168.16.20:18610", origins)).toBe(false);
    expect(mw.hostAllowed(undefined, origins)).toBe(false);
    const page = mw.accessPage("192.168.16.20:18610<script>", origins);
    expect(page).toContain("http://127.0.0.1:18610");
    expect(page).toContain("ssh -N -L 18610:127.0.0.1:18610 &lt;dell&gt;");
    expect(page).toContain("http://localhost:18610");
    expect(page).not.toContain("<script>");
    expect(page).not.toMatch(/<script/i);
  });
});

// ------------------------------------------------------------------------------------------------------------------
// Review findings (independent review of cf9fce3, 2026-11-24): regression cases for the fixes made after it.

describe("review #6/#7: offline is confirmed, a stuck browser escalates, the outage does not count as unhealthy", () => {
  const base = {
    safetyNetMs: 60,
    firstConnectMs: 200,
    afterReloadMs: 150,
    afterRecreateMs: 150,
    offlineBackoffMs: [40, 80, 120],
    restartBackoffMs: [10, 20, 30],
    reloadTimeoutMs: 200,
    livenessTimeoutMs: 100,
    watchdogEveryMs: 50,
    unhealthyMaxMs: 400,
    maxReloadAttempts: 2,
    maxRecreateAttempts: 1,
  };
  function rig({ timings = {}, failWith = "net" } = {}) {
    let page = new MockPage();
    const net = { up: true, tcp: true, browser: true };
    const wire = (p) => {
      p.reload = p.goto = async (url) => {
        p.navigations += 1;
        if (!net.browser) {
          throw new Error(failWith === "timeout" ? "page.goto: Timeout 200ms exceeded." : `page.goto: net::ERR_CONNECTION_REFUSED at ${url}`);
        }
        p.navigate(url || p._url);
        setTimeout(() => p.openGateway("42"), 5);
        return null;
      };
    };
    wire(page);
    const browser = {
      isLaunched: true,
      getPage: async () => page,
      recreatePage: async () => {
        page = new MockPage();
        wire(page);
        return page;
      },
      closePage: async () => {},
      _withRealtimePageLock: (fn) => fn(),
    };
    const tap = new GatewayTap({ browser, origin: ORIGIN, timings: { ...base, ...timings }, reachable: async () => net.tcp });
    return { tap, net, page: () => page };
  }

  it("REGRESSION: a page TIMEOUT while this machine reaches Discord is a page problem (breaker), not 'offline'", async () => {
    const { tap, net } = rig({ failWith: "timeout" });
    const phases = [];
    tap.on("phase", ({ phase }) => phases.push(phase));
    await tap.start();
    expect(await waitUntil(() => tap.phase === "connected")).toBe(true);
    net.browser = false; // pages time out, TCP still fine
    tap._ws.current.emit("close");
    expect(await waitUntil(() => tap.phase === "failed", { timeoutMs: 8000 })).toBe(true);
    expect(phases).not.toContain("offline");
    await tap.stop();
  });

  it("REGRESSION: 'offline' in the browser while this machine reaches Discord for too long -> parked as browser_network_stuck", async () => {
    const { tap, net } = rig({ timings: { browserStuckMs: 600 } });
    await tap.start();
    expect(await waitUntil(() => tap.phase === "connected")).toBe(true);
    net.browser = false; // net::ERR_* in the browser only
    tap._ws.current.emit("close");
    expect(await waitUntil(() => tap.phase === "offline", { timeoutMs: 3000 })).toBe(true);
    expect(await waitUntil(() => tap.phase === "failed", { timeoutMs: 6000 })).toBe(true);
    expect(tap.failedReason).toBe("browser_network_stuck");
    await tap.stop();
  });

  it("REGRESSION: after an outage longer than unhealthyMaxMs the page is NOT reloaded again while the client connects", async () => {
    const { tap, net, page } = rig();
    await tap.start();
    expect(await waitUntil(() => tap.phase === "connected")).toBe(true);
    net.browser = false;
    net.tcp = false; // a real outage
    tap._ws.current.emit("close");
    expect(await waitUntil(() => tap.phase === "offline", { timeoutMs: 3000 })).toBe(true);
    await sleep(900); // > unhealthyMaxMs (400)
    // the network comes back, but this time the client needs a while to connect its gateway
    const p = page();
    p.goto = async (url) => {
      p.navigations += 1;
      p.navigate(url);
      setTimeout(() => p.openGateway("42"), 300); // 300 ms < afterReloadMs + unhealthyMaxMs
      return null;
    };
    net.browser = true;
    net.tcp = true;
    const loadsBefore = p.navigations;
    expect(await waitUntil(() => tap.phase === "connected", { timeoutMs: 3000 })).toBe(true);
    expect(p.navigations - loadsBefore).toBe(1); // one re-open, no extra "unhealthy_too_long" reload
    await tap.stop();
  });
});

describe("review #4: export reads have an hourly / daily budget (long breaks); the backfill is not counted", () => {
  it("REGRESSION: the 4th export read in the hour waits for the budget; a backfill read still goes; it survives a restart", async () => {
    const page = scriptedReaderPage([json(200, [])]);
    const reader = new DiscordReader({
      getPage: async () => page,
      getToken: () => "tok",
      getClientHeaders: () => ({ "x-super-properties": "e30=" }),
      origin: ORIGIN,
      pacing: fastPacing,
      budget: { perHour: 3, perDay: 100 },
    });
    for (let i = 0; i < 3; i += 1) expect((await reader.get(`/channels/${i + 1}/messages`, {}, { budget: "export" })).status).toBe(200);
    const err = await reader.get("/channels/9/messages", {}, { budget: "export" }).catch((e) => e);
    expect(err).toMatchObject({ code: "read_budget" });
    expect(Date.parse(err.detail)).toBeGreaterThan(Date.now() + 55 * 60_000);
    expect((await reader.get("/channels/9/messages")).status).toBe(200); // not an export read
    const other = new DiscordReader({ getPage: async () => page, getToken: () => "tok", getClientHeaders: () => ({}), origin: ORIGIN, pacing: fastPacing, budget: { perHour: 3, perDay: 100 } });
    other.restoreBudget(reader.budgetSnapshot());
    await expect(other.get("/channels/9/messages", {}, { budget: "export" })).rejects.toMatchObject({ code: "read_budget" });
  });
});

describe("review #5: a lifted '403s in a row' block does not come back for the same channels", () => {
  it("REGRESSION: after the owner unblocks, the same refused channels are plain 'no access'", async () => {
    const forbidden = json(403, { message: "Missing Access", code: 50001 });
    const page = scriptedReaderPage([forbidden]);
    const reader = readerFor(page);
    for (let i = 0; i < 4; i += 1) expect((await reader.get(`/channels/${50 + i}/messages`)).status).toBe(403);
    await expect(reader.get("/channels/54/messages")).rejects.toMatchObject({ detail: "consecutive_403" });
    reader.clearBlock();
    for (let i = 0; i < 5; i += 1) expect((await reader.get(`/channels/${50 + i}/messages`)).status).toBe(403);
    expect(reader.blocked).toBeNull();
  });
});

describe("review #2: a long or open-ended window is a big export too", async () => {
  const runner = await import("../../src/export/runner.js");
  it("REGRESSION: a range without a start, or more than 90 days, needs confirm", () => {
    expect(() => runner.validateOptions({ scope: "range", to: "2026-11-01" })).toThrow(/confirm_required/);
    expect(() => runner.validateOptions({ scope: "recent", days: 120 })).toThrow(/confirm_required/);
    expect(() => runner.validateOptions({ scope: "range", from: "2026-01-01", to: "2026-11-01" })).toThrow(/confirm_required/);
    expect(runner.validateOptions({ scope: "range", from: "2026-10-01", to: "2026-11-01" }).from).toBeTruthy();
    expect(runner.validateOptions({ scope: "recent", days: 90 }).days).toBe(90);
    expect(runner.validateOptions({ scope: "range", to: "2026-11-01", confirm: true }).from).toBeNull();
  });
});

describe("review #12: the profile-lock reclaim fails closed", async () => {
  const { reclaimStaleProfileLock } = await import("../../src/engine/profile-lock.js").catch(() => ({}));
  it("an unreadable lock target or an unreadable process list leaves the lock in place", async () => {
    expect(typeof reclaimStaleProfileLock).toBe("function");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "solo-lock2-"));
    fs.symlinkSync("garbage-without-pid", path.join(dir, "SingletonLock"));
    expect((await reclaimStaleProfileLock(dir, { allowForeignHost: true, listOwned: async () => [] })).reason).toBe("lock_target_unreadable");
    fs.rmSync(path.join(dir, "SingletonLock"));
    fs.symlinkSync("otherhost-7", path.join(dir, "SingletonLock"));
    const r = await reclaimStaleProfileLock(dir, { allowForeignHost: true, procRoot: path.join(dir, "no-proc-here") });
    expect(r.reason).toBe("process_scan_unavailable");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("B3 (container run 2026-11-24): socket churn does not postpone the safety net", () => {
  it("REGRESSION: while Discord is down the client retries its gateway every few ms; the page is still reloaded at the safety-net time", async () => {
    const page = new MockPage();
    page.onNavigated = (url) => url.startsWith(`${ORIGIN}/channels/`) && page.openGateway("42");
    const browser = { isLaunched: true, getPage: async () => page, recreatePage: async () => page, closePage: async () => {}, _withRealtimePageLock: (fn) => fn() };
    const tap = new GatewayTap({
      browser,
      origin: ORIGIN,
      reachable: async () => false,
      timings: { safetyNetMs: 300, firstConnectMs: 400, afterReloadMs: 400, unhealthyMaxMs: 60_000, watchdogEveryMs: 60_000, offlineBackoffMs: [5000], reloadTimeoutMs: 200 },
    });
    await tap.start();
    expect(await waitUntil(() => tap.phase === "connected")).toBe(true);
    page.network = "down";
    tap._ws.current.emit("close");
    // the client's own reconnect attempts: a new socket every 50 ms that dies at once
    const churn = setInterval(() => {
      const ws = new EventEmitter();
      ws.url = () => GATEWAY;
      page.emit("websocket", ws);
      setTimeout(() => ws.emit("close"), 10);
    }, 50);
    const reloadsBefore = tap.stats.reloads;
    const t0 = Date.now();
    const ok = await waitUntil(() => tap.stats.reloads > reloadsBefore || tap.phase === "offline", { timeoutMs: 3000 });
    clearInterval(churn);
    expect(ok).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1500);
    await tap.stop();
  });
});
