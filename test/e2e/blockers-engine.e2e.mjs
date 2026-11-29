// Engine E2E for B1 (login detection) and B3 (outages) of FIXLIST-2026-11-24: a real Chromium (Patchright) drives the
// fake Discord through DiscordSession, exactly like the app (no DB, no app server). For B3 an outage proxy sits in
// front of the fake (refuse = connection refused / blackhole = nothing flows), so the fake keeps its state (token,
// sessions) while the browser cannot reach it. Never touches a real Discord.
// Usage: node test/e2e/blockers-engine.e2e.mjs [--only login|outage] [--long]
//   --long adds the real-timing runs: a 1-minute and a 10-minute outage with the production tap timings.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FAKE_PORT = 18660;
const PROXY_PORT = 18661;
const PROXY_ORIGIN = `http://127.0.0.1:${PROXY_PORT}`;
Object.assign(process.env, {
  SOLO_TEST_MODE: "1",
  DISCORD_ORIGIN: PROXY_ORIGIN,
  DISCORD_GATEWAY_HOSTS: `127.0.0.1:${PROXY_PORT}`,
  DISCORD_LOGIN_TIMEOUT_MS: "45000",
  LOG_LEVEL: process.env.LOG_LEVEL || "warn",
});

const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;
const LONG = args.includes("--long");

const { DiscordSession } = await import("../../src/engine/session.js");
const { startFakeDiscord } = await import("../fake-discord/index.mjs");
const { startOutageProxy } = await import("../fake-discord/outage-proxy.mjs");
const { makeChecker, sleep, waitFor, coolDown } = await import("./lib.mjs");

const check = makeChecker();
const t0 = Date.now();
const ts = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const profiles = [];
let fake;
let proxy;

const SHORT = {
  safetyNetMs: 2000,
  firstConnectMs: 4000,
  afterReloadMs: 3000,
  afterRecreateMs: 4000,
  restartBackoffMs: [200, 400, 600, 800, 1000],
  reloadTimeoutMs: 4000,
  livenessTimeoutMs: 2000,
  maxReloadAttempts: 2,
  maxRecreateAttempts: 2,
  unhealthyMaxMs: 6000,
  watchdogEveryMs: 1000,
  offlineBackoffMs: [1000, 2000, 3000],
  staleFramesMs: 20_000,
};

function newProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "solo-e2e-profile-"));
  profiles.push(dir);
  return dir;
}

function newSession({ expectedUserId = null, tapTimings = SHORT, retry, loginWatch } = {}) {
  const saved = [];
  const session = new DiscordSession({
    getAccount: async () => ({ discordUserId: expectedUserId }),
    saveIdentity: async (user) => saved.push(user),
    browserOptions: { userDataDir: newProfile(), headless: true, channel: "chromium", origin: PROXY_ORIGIN },
    tapTimings,
    retry,
    loginWatch,
  });
  const states = [];
  session.on("state", (s) => {
    if (states.at(-1) !== s.state) states.push(s.state);
  });
  const logins = [];
  session.on("login.status", (s) => logins.push(s));
  const dispatches = [];
  session.on("dispatch", (e) => dispatches.push(e.t));
  return { session, states, logins, saved, dispatches };
}

/** Fill the fake login page like a person (no screencast needed at engine level). */
async function typeCredentials(session, { submit = true } = {}) {
  const page = await waitFor(() => session.browser.pages.get("login"), { label: "login tab" });
  await page.waitForSelector('input[name="email"]', { timeout: 30_000 });
  const creds = fake.world.summary().credentials;
  await page.fill('input[name="email"]', creds.email);
  await page.fill('input[name="password"]', creds.password);
  if (submit) await page.click("#submit");
  return page;
}

async function finished(logins, timeoutMs = 60_000) {
  return waitFor(() => logins.find((s) => s.state === "connected" || s.state === "failed"), { timeoutMs, label: "login result" });
}

async function connectedSession(opts = {}) {
  const s = newSession(opts);
  await fake.control.config({ loginLanding: null, captcha: false, mfa: false, landingGateway: true });
  await s.session.startLogin({ onFrame: () => {} });
  await typeCredentials(s.session);
  const result = await finished(s.logins);
  if (result.state !== "connected") throw new Error(`fake login failed: ${JSON.stringify(result)}`);
  await waitFor(() => s.session.state === "connected", { timeoutMs: 30_000, label: "realtime connected" });
  return s;
}

async function messageArrives(s, label) {
  const before = s.dispatches.length;
  fake.control.message({ channelId: fake.world.summary().ids.dmLong, content: `after ${label}` });
  await waitFor(() => s.dispatches.slice(before).includes("MESSAGE_CREATE"), { timeoutMs: 20_000, label: `a live message after ${label}` });
}

// ------------------------------------------------------------------------------------------------ B1: login
async function loginScenarios() {
  await check.step("B1 REGRESSION: a login that lands on /quest-home (its own gateway READY) succeeds, not 'login_timeout'", async () => {
    const s = newSession();
    await fake.control.config({ loginLanding: "/quest-home", landingGateway: true, captcha: false, mfa: false });
    const started = Date.now();
    await s.session.startLogin({ onFrame: () => {} });
    const page = await typeCredentials(s.session);
    await waitFor(() => page.isClosed() || page.url().includes("/quest-home"), { timeoutMs: 20_000, label: "landed on /quest-home" });
    const r = await finished(s.logins);
    if (r.state !== "connected") throw new Error(`login ${r.state} ${r.reason || ""}`);
    const via = s.logins.find((x) => x.state === "verifying")?.via;
    if (via !== "ready") throw new Error(`detected via ${via}`);
    await waitFor(() => s.session.state === "connected", { timeoutMs: 30_000, label: "monitor connected" });
    await s.session.shutdown();
    return `connected in ${((Date.now() - started) / 1000).toFixed(1)} s via ${via}; saved user ${s.saved[0]?.id}`;
  });

  await check.step("B1: the usual landing (/channels/@me) still succeeds by URL", async () => {
    const s = newSession();
    await fake.control.config({ loginLanding: null, landingGateway: true });
    await s.session.startLogin({ onFrame: () => {} });
    await typeCredentials(s.session);
    const r = await finished(s.logins);
    if (r.state !== "connected") throw new Error(`login ${r.state} ${r.reason || ""}`);
    const via = s.logins.find((x) => x.state === "verifying")?.via;
    await s.session.shutdown();
    return `via ${via}`;
  });

  await check.step("B1: a landing page that never opens the gateway is confirmed by the separate probe tab", async () => {
    const s = newSession({ loginWatch: { probeDelayMs: 2000, probeIntervalMs: 4000, probeTimeoutMs: 15_000 } });
    await fake.control.config({ loginLanding: "/shop", landingGateway: false });
    await s.session.startLogin({ onFrame: () => {} });
    await typeCredentials(s.session);
    const r = await finished(s.logins);
    if (r.state !== "connected") throw new Error(`login ${r.state} ${r.reason || ""}`);
    const via = s.logins.find((x) => x.state === "verifying")?.via;
    if (via !== "probe") throw new Error(`detected via ${via}`);
    await s.session.shutdown();
    return `via ${via}`;
  });

  await check.step("B1: a 2FA step stays on /login: no success until the code is entered", async () => {
    const s = newSession();
    await fake.control.config({ loginLanding: "/quest-home", landingGateway: true, mfa: true });
    await s.session.startLogin({ onFrame: () => {} });
    const page = await typeCredentials(s.session);
    await page.waitForSelector("#mfa-form:not([hidden])", { timeout: 20_000 });
    await sleep(5000);
    if (s.logins.some((x) => x.state === "connected" || x.state === "verifying")) throw new Error("declared logged in during the 2FA step");
    if (!page.url().includes("/login")) throw new Error(`2FA not on /login: ${page.url()}`);
    await page.fill("#mfa-code", "123456");
    await page.click("#mfa-submit");
    const r = await finished(s.logins);
    await fake.control.config({ mfa: false });
    if (r.state !== "connected") throw new Error(`login ${r.state} ${r.reason || ""}`);
    await s.session.shutdown();
    return "waited through the 2FA step, then connected";
  });

  await check.step("B1: a captcha stays on /login: no success until it is solved", async () => {
    const s = newSession();
    await fake.control.config({ loginLanding: "/quest-home", landingGateway: true, captcha: true, mfa: false });
    await s.session.startLogin({ onFrame: () => {} });
    const page = await typeCredentials(s.session);
    await page.waitForSelector("#captcha:not([hidden])", { timeout: 20_000 });
    await sleep(3000);
    if (s.logins.some((x) => x.state === "connected" || x.state === "verifying")) throw new Error("declared logged in during the captcha");
    await page.click("#captcha-box");
    const r = await finished(s.logins);
    await fake.control.config({ captcha: false });
    if (r.state !== "connected") throw new Error(`login ${r.state} ${r.reason || ""}`);
    await s.session.shutdown();
    return "captcha solved, then connected";
  });

  await check.step("B1: the wrong Discord account is still refused when the login lands on /quest-home", async () => {
    const s = newSession({ expectedUserId: "111111111111111111" });
    await fake.control.config({ loginLanding: "/quest-home", landingGateway: true, captcha: false });
    await s.session.startLogin({ onFrame: () => {} });
    await typeCredentials(s.session);
    const r = await finished(s.logins);
    await fake.control.config({ loginLanding: null });
    if (r.state !== "failed" || r.reason !== "wrong_account") throw new Error(`got ${r.state} ${r.reason}`);
    if (s.saved.length) throw new Error("the other account's identity was saved");
    if (s.session.state !== "wrong_account") throw new Error(`state ${s.session.state}`);
    await s.session.shutdown();
    return `refused (${r.actual} is not ${r.expected})`;
  });
}

// ------------------------------------------------------------------------------------------------ B3: outages
async function outage(s, { mode, downMs, label }) {
  const before = fake.control.state();
  const tapBefore = { ...s.session.tap.stats };
  console.log(`  ${ts()} ${label}: proxy down (${mode}) for ${downMs / 1000} s`);
  await proxy.down(mode);
  const downAt = Date.now();
  let sawOffline = false;
  let sawError = false;
  while (Date.now() - downAt < downMs) {
    if (s.session.state === "offline") sawOffline = true;
    if (s.session.state === "error") sawError = true;
    await sleep(250);
  }
  const during = fake.control.state();
  await proxy.up();
  const upAt = Date.now();
  await waitFor(() => s.session.state === "connected", { timeoutMs: 120_000, everyMs: 250, label: `${label}: connected again` });
  const recoverMs = Date.now() - upAt;
  await messageArrives(s, label);
  const stats = s.session.tap.stats;
  return {
    sawOffline,
    sawError,
    recoverMs,
    identifiesDuringOutage: during.identifies - before.identifies,
    resumesDuringOutage: during.resumes - before.resumes,
    reloads: stats.reloads - tapBefore.reloads,
    recreates: stats.recreates - tapBefore.recreates,
    outages: stats.outages - tapBefore.outages,
  };
}

async function outageScenarios() {
  await coolDown();
  await fake.control.config({ heartbeatIntervalMs: 3000 });
  const s = await connectedSession();

  await check.step("B3 REGRESSION: Discord unreachable (connection refused) far longer than the breaker -> reconnects by itself", async () => {
    const r = await outage(s, { mode: "refuse", downMs: 40_000, label: "refuse 40 s" });
    if (!r.sawOffline) throw new Error("never showed 'offline'");
    if (r.sawError) throw new Error("parked in 'error' during a plain network outage");
    if (r.identifiesDuringOutage || r.resumesDuringOutage) throw new Error("gateway traffic reached Discord during the outage");
    if (r.recreates) throw new Error(`${r.recreates} tab recreates for a network outage`);
    return `recovered ${(r.recoverMs / 1000).toFixed(1)} s after the network came back; ${r.reloads} page loads while down, 0 recreates`;
  });

  await check.step("B3: a dead line (blackhole: nothing flows, no RST) -> 'offline' -> recovers", async () => {
    const r = await outage(s, { mode: "blackhole", downMs: 40_000, label: "blackhole 40 s" });
    if (!r.sawOffline) throw new Error("never showed 'offline'");
    if (r.sawError) throw new Error("parked in 'error'");
    return `recovered ${(r.recoverMs / 1000).toFixed(1)} s after; ${r.reloads} page loads`;
  });

  await check.step("B3: a flapping network (8 x down 3 s / up 3 s) ends connected, never parked", async () => {
    const statesBefore = s.states.length;
    for (let i = 0; i < 8; i += 1) {
      await proxy.down(i % 2 ? "blackhole" : "refuse");
      await sleep(3000);
      await proxy.up();
      await sleep(3000);
    }
    await waitFor(() => s.session.state === "connected", { timeoutMs: 90_000, label: "connected after flapping" });
    await messageArrives(s, "flapping");
    const seen = s.states.slice(statesBefore);
    if (seen.includes("error")) throw new Error(`parked: ${seen.join(" -> ")}`);
    return `states ${seen.join(" -> ")}`;
  });

  await check.step("B3 REGRESSION: the site answers but the gateway does not (partial outage) -> parked -> restarted by itself", async () => {
    const s2 = await connectedSession({ retry: { baseMs: 3000, maxMs: 6000 } });
    s.session.shutdown().catch(() => {});
    fake.control.gatewayDown({ down: true });
    await waitFor(() => s2.session.state === "error", { timeoutMs: 120_000, label: "parked (breaker exhausted)" });
    const snap = s2.session.snapshot();
    if (!snap.retry?.at) throw new Error("no restart scheduled while the owner wants monitoring");
    await sleep(4000);
    fake.control.gatewayDown({ down: false });
    await waitFor(() => s2.session.state === "connected", { timeoutMs: 90_000, label: "restarted and connected" });
    await messageArrives(s2, "partial outage");
    await s2.session.shutdown();
    return `parked (${snap.lastError}), restart #${snap.retry.attempt} scheduled, connected again`;
  });

  await check.step("B3 (review #6): Discord accepts TCP but never answers (hang) -> not labelled 'offline'; parked -> restarted -> recovers", async () => {
    const s3 = await connectedSession({ retry: { baseMs: 3000, maxMs: 6000 } });
    const statesBefore = s3.states.length;
    await proxy.down("hang");
    await sleep(30_000);
    // Only the hang itself counts for the label (when it ends, the proxy resets the held connections: a real
    // connection reset, which may show "offline" for one probe).
    const during = s3.states.slice(statesBefore);
    await proxy.up();
    await waitFor(() => s3.session.state === "connected", { timeoutMs: 180_000, everyMs: 500, label: "connected after the hang" });
    await messageArrives(s3, "hang");
    const seen = s3.states.slice(statesBefore);
    await s3.session.shutdown();
    if (during.includes("offline")) throw new Error(`labelled offline while TCP connects: ${during.join(" -> ")}`);
    if (!during.some((st) => st === "reconnecting" || st === "error")) throw new Error(`no outage seen: ${during.join(" -> ")}`);
    return `during the hang: ${during.join(" -> ")}; overall ${seen.join(" -> ")}`;
  });

  await s.session.shutdown().catch(() => {});

  if (LONG) {
    await coolDown();
    await fake.control.config({ heartbeatIntervalMs: 41250 });
    const real = await connectedSession({ tapTimings: {} }); // the production timings
    for (const minutes of [1, 10]) {
      await check.step(`B3 (production timings): a ${minutes}-minute outage -> reconnects by itself`, async () => {
        const r = await outage(real, { mode: "refuse", downMs: minutes * 60_000, label: `refuse ${minutes} min` });
        if (r.sawError) throw new Error("parked in 'error'");
        if (!r.sawOffline) throw new Error("never showed 'offline'");
        return `recovered ${(r.recoverMs / 1000).toFixed(1)} s after the network came back; ${r.reloads} page loads in ${minutes} min, 0 IDENTIFY while down`;
      });
    }
    await real.session.shutdown().catch(() => {});
  }
}

try {
  fake = await startFakeDiscord({ port: FAKE_PORT, seed: 3, options: { captcha: false, publicOrigin: PROXY_ORIGIN } });
  proxy = await startOutageProxy({ listenPort: PROXY_PORT, targetPort: FAKE_PORT });
  check.pass("stack up", `fake ${fake.directOrigin} behind the outage proxy ${PROXY_ORIGIN}`);
  if (!only || only === "login") await loginScenarios();
  if (!only || only === "outage") await outageScenarios();
} catch (error) {
  check.fail("harness", error?.stack || String(error));
} finally {
  await proxy?.close().catch(() => {});
  await fake?.close().catch(() => {});
  for (const dir of profiles) fs.rmSync(dir, { recursive: true, force: true });
  const failed = check.results.filter((r) => !r.ok);
  console.log(`\n${check.results.length - failed.length}/${check.results.length} passed (${ts()})`);
  process.exitCode = failed.length ? 1 : 0;
  setTimeout(() => process.exit(process.exitCode), 2000).unref();
}
