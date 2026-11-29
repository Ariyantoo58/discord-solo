// Engine smoke test against the fake Discord, no app / DB: a real Chrome profile logs in on the fake login page,
// the gateway tap reaches READY, the reader pages a channel from inside the page, a kick is recovered natively.
// Usage: node test/e2e/engine-smoke.e2e.mjs
// It sets its own test environment BEFORE loading the engine (2026-11-27: a run started without the env vars its usage
// line used to ask for had the tap open https://discord.com, the config default, anonymously): the fake Discord on
// 127.0.0.1 is the only origin, and the tap is given it explicitly too.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const given = process.env.DISCORD_ORIGIN || "";
const PORT = /^http:\/\/127\.0\.0\.1:\d+$/.test(given) ? Number(new URL(given).port) : 18640;
Object.assign(process.env, { SOLO_TEST_MODE: "1", DISCORD_ORIGIN: `http://127.0.0.1:${PORT}`, DISCORD_GATEWAY_HOSTS: `127.0.0.1:${PORT}` });
const { DiscordBrowser } = await import("../../src/engine/browser.js");
const { GatewayTap } = await import("../../src/engine/gateway-tap.js");
const { DiscordReader } = await import("../../src/engine/reader.js");
const { startFakeDiscord } = await import("../fake-discord/index.mjs");
const { control, makeChecker, sleep, waitFor } = await import("./lib.mjs");
const check = makeChecker();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "solo-profile-"));
let fake;
let browser;

try {
  fake = await startFakeDiscord({ port: PORT, seed: 3, options: { captcha: false } });
  const summary = fake.world.summary();
  browser = new DiscordBrowser({ userDataDir: profile, headless: true, channel: "chromium", origin: fake.origin });

  await check.step("login on the fake login page", async () => {
    const { alreadyLoggedIn, page } = await browser.prepareLogin("login");
    if (alreadyLoggedIn) throw new Error("fresh profile claims to be logged in");
    await page.fill('input[name="email"]', summary.credentials.email);
    await page.fill('input[name="password"]', summary.credentials.password);
    await page.click('button[type="submit"]');
    if (!(await browser.waitForLoginSuccess("login", 20_000))) throw new Error("no success");
    await browser.closePage("login");
  });

  const tap = new GatewayTap({ browser, origin: fake.origin, timings: { safetyNetMs: 8000, firstConnectMs: 10_000 } });
  const events = [];
  tap.on("dispatch", (e) => events.push(e.t));
  await check.step("gateway tap reaches READY with the token and client headers", async () => {
    await tap.start();
    await waitFor(() => tap.phase === "connected" && tap.token && tap.clientHeaders, { label: "connected + token + headers", timeoutMs: 20_000 });
    return `events ${events.slice(0, 4).join(",")}`;
  });

  const reader = new DiscordReader({
    getPage: async () => (tap.healthy ? tap.page : null),
    getToken: () => tap.token,
    getClientHeaders: () => tap.clientHeaders,
    origin: fake.origin,
    pacing: { minIntervalMs: 5, jitterMs: 5, pauseEvery: 0, pauseMinMs: 0, pauseMaxMs: 0, timeoutMs: 20_000, maxRetries: 3 },
  });
  await check.step("reader pages #long-history (after=) from inside the page: 3000 unique ids", async () => {
    const seen = new Set();
    let after = "0";
    for (let i = 0; i < 40; i += 1) {
      const r = await reader.get(`/channels/${summary.ids.chLong}/messages`, { limit: 100, after });
      if (r.status !== 200) throw new Error(`status ${r.status}`);
      const batch = [...r.data].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      for (const m of batch) seen.add(m.id);
      if (batch.length < 100) break;
      after = batch.at(-1).id;
    }
    if (seen.size !== 3000) throw new Error(`got ${seen.size}`);
    const log = await control(fake.origin, "requests?since=0");
    const list = Array.isArray(log) ? log : log.requests;
    const reads = list.filter((x) => String(x.path).includes(`/channels/${summary.ids.chLong}/messages`));
    if (!reads.every((x) => x.hasAuthorization && x.hasSuperProperties)) throw new Error("a read without the client headers");
    return `${reads.length} reads, all with Authorization + X-Super-Properties`;
  });

  await check.step("a live MESSAGE_CREATE arrives through the tap", async () => {
    const n = events.length;
    await control(fake.origin, "message", { channelId: summary.ids.dmLong, content: "smoke hello" });
    await waitFor(() => events.slice(n).includes("MESSAGE_CREATE"), { label: "MESSAGE_CREATE" });
  });

  await check.step("kick: the client reconnects by itself (no reload) and RESUMEs", async () => {
    const reloads = tap.stats.reloads;
    await control(fake.origin, "kick", { code: 4000 });
    await waitFor(() => tap.stats.disconnects > 0 && tap.phase === "connected" && tap.stats.resumes > 0, { label: "resumed", timeoutMs: 20_000 });
    if (tap.stats.reloads !== reloads) throw new Error("a page reload happened");
    return `resumes ${tap.stats.resumes}`;
  });

  await check.step("expired session -> login_required", async () => {
    await control(fake.origin, "expire");
    await waitFor(() => tap.phase === "login_required", { label: "login_required", timeoutMs: 20_000 });
  });
  await tap.stop();
  await sleep(200);
} catch (error) {
  check.fail("harness", error?.stack || String(error));
} finally {
  await browser?.close().catch(() => {});
  await fake?.close().catch(() => {});
  fs.rmSync(profile, { recursive: true, force: true });
  const failed = check.results.filter((r) => !r.ok);
  console.log(`\n${check.results.length - failed.length}/${check.results.length} passed`);
  process.exitCode = failed.length ? 1 : 0;
}
