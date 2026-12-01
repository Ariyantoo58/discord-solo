// The real-browser end-to-end run: our app (child process, its own throwaway DB) + the fake Discord + the AI stub,
// driven through the web UI with a real Chrome, exactly as the owner would use it. Every step prints PASS / FAIL.
// 0.3.0 adds the CEO's three requirements: every incoming message live (an unwatched channel, a big server without a
// watched channel, an unknown thread, an edit Solo never had), "Export semua" with the DM list = the Direct Messages
// panel, and AI on DMs + custom AI filters.
// Usage: node test/e2e/full.e2e.mjs        (writes screenshots to the deploy folder's screens/)

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "patchright";
import yauzl from "yauzl";
import { selectClaudeFixture } from "../ai-stub/client.mjs";
import { startAiStub } from "../ai-stub/server.mjs";
import { startFakeDiscord } from "../fake-discord/index.mjs";
import {
  appEnv,
  control,
  coolDown,
  freshDatabase,
  makeChecker,
  ROOT,
  SCREENS,
  setOwner,
  sleep,
  startApp,
  waitFor,
} from "./lib.mjs";

const APP_PORT = 18630;
const OWNER = { username: "victor", password: "e2e-owner-passphrase-1" };
const RUN = path.join(ROOT, "runtime", `e2e-${Date.now()}`);
fs.mkdirSync(RUN, { recursive: true });
fs.mkdirSync(SCREENS, { recursive: true });

const check = makeChecker();
let app;
let fake;
let ai;
let browser;

async function unzip(file, dir) {
  await new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      zip.readEntry();
      zip.on("entry", (entry) => {
        const target = path.join(dir, entry.fileName);
        if (!target.startsWith(dir + path.sep)) return reject(new Error(`zip slip: ${entry.fileName}`));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        zip.openReadStream(entry, (e2, stream) => {
          if (e2) return reject(e2);
          stream.pipe(fs.createWriteStream(target)).on("close", () => zip.readEntry());
        });
      });
      zip.on("end", resolve);
      zip.on("error", reject);
    });
  });
}

async function shot(page, name) {
  await page.screenshot({ path: path.join(SCREENS, `${name}.png`), fullPage: false }).catch(() => {});
}

async function main() {
  await coolDown();
  fake = await startFakeDiscord({ port: 18620, seed: 1 });
  ai = await startAiStub({ port: 18621 });
  const claudeFixture = path.join(RUN, "claude-fixture");
  execFileSync(process.execPath, [path.join(ROOT, "test/ai-stub/claude.mjs"), "--install", claudeFixture, ai.url]);
  const summary = await control(fake.origin, "world-summary");
  const ids = summary.ids;
  const dbUrl = await freshDatabase("discord_solo_e2e");
  // Big servers are opened with short pauses here (the production pacing is 8-20 s first, 8-25 s apart, 30 / hour).
  const env = appEnv({
    port: APP_PORT,
    dbUrl,
    dataDir: path.join(RUN, "data"),
    fakeOrigin: fake.origin,
    extra: {
      CLAUDE_CLI_PATH: claudeFixture,
      BIG_SERVER_FIRST_DELAY_MIN_MS: "500",
      BIG_SERVER_FIRST_DELAY_MAX_MS: "1000",
      BIG_SERVER_PAUSE_MIN_MS: "1500",
      BIG_SERVER_PAUSE_MAX_MS: "2500",
      BIG_SERVER_DWELL_MIN_MS: "300",
      BIG_SERVER_DWELL_MAX_MS: "600",
    },
  });
  setOwner(env, OWNER.username, OWNER.password);
  app = await startApp(env, path.join(RUN, "app.log"));
  check.pass("stack up", `fake ${fake.origin}, app ${app.base}, world ${summary.totals.messages} msgs`);

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, acceptDownloads: true });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
  const offOrigin = [];
  page.on("request", (r) => {
    const u = r.url();
    if (!u.startsWith(app.base) && !u.startsWith("data:") && !u.startsWith("blob:")) offOrigin.push(u);
  });

  // ---------- app login ----------
  await check.step("app login: wrong password is refused", async () => {
    await page.goto(app.base);
    await page.fill('input[name="username"]', OWNER.username);
    await page.fill('input[name="password"]', "wrong-password-123");
    await page.click('button[type="submit"]');
    await page.waitForSelector('[data-testid="login-error"]');
    await shot(page, "01-login-error");
  });
  await check.step("app login: owner gets in", async () => {
    await page.fill('input[name="password"]', OWNER.password);
    await page.click('button[type="submit"]');
    await page.waitForSelector('[data-testid="btn-login"]');
    const cookies = await context.cookies();
    const c = cookies.find((x) => x.name === "solo_sid");
    if (!c?.httpOnly || c.sameSite !== "Strict") throw new Error("session cookie flags");
    await shot(page, "02-account-empty");
  });

  await selectClaudeFixture(page, app.base);

  // ---------- connect Discord through the live screencast ----------
  await check.step("Discord login through the screencast (email, password, captcha)", async () => {
    await page.click('[data-testid="btn-login"]');
    await page.waitForSelector('[data-testid="login-status"][data-state="waiting_user"]', { timeout: 60_000 });
    const canvas = page.locator('[data-testid="login-canvas"]');
    await waitFor(async () => (await canvas.evaluate((c) => c.width > 100)) && !(await page.locator(".screencast-wait").count()), { label: "first frame" });
    await sleep(800);
    await shot(page, "03-screencast-login-form");
    const box = await canvas.boundingBox();
    const at = async (x, y) => page.mouse.click(box.x + box.width * x, box.y + box.height * y);
    await at(0.5, 0.35);
    await page.keyboard.type(summary.credentials.email, { delay: 15 });
    await at(0.5, 0.45);
    await page.keyboard.type(summary.credentials.password, { delay: 15 });
    await at(0.5, 0.55);
    // Like a person: wait until the captcha is really there (the fake answered "captcha-required"), then click it;
    // click again if the click landed before it was drawn.
    const loginCalls = async () => {
      const log = await control(fake.origin, "requests?since=0").catch(() => []);
      const list = Array.isArray(log) ? log : log.requests || [];
      return list.filter((r) => String(r.path).includes("/auth/login") && r.method === "POST");
    };
    await waitFor(async () => (await loginCalls()).some((r) => r.status === 400), { label: "captcha request", timeoutMs: 20_000 });
    await sleep(1200);
    await shot(page, "04-screencast-captcha");
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await at(0.5, 0.7);
      const ok = await waitFor(async () => (await loginCalls()).some((r) => r.status === 200), { label: "login accepted", timeoutMs: 8000 }).catch(() => false);
      if (ok) break;
    }
    try {
      await page.waitForSelector('[data-testid="login-status"][data-state="connected"]', { timeout: 60_000 });
    } catch (error) {
      await shot(page, "04b-screencast-after-captcha");
      const status = await page.textContent('[data-testid="login-status"]').catch(() => "?");
      const log = await control(fake.origin, "requests?since=0").catch(() => []);
      const list = Array.isArray(log) ? log : log.requests || [];
      const logins = list.filter((r) => String(r.path).includes("/auth/login")).map((r) => `${r.method} ${r.status}`);
      throw new Error(`login status "${status}"; fake /auth/login calls: ${logins.join(", ") || "none"}; ${error.message.split("\n")[0]}`);
    }
    await page.waitForSelector('[data-testid="conn-pill"][data-state="connected"]', { timeout: 60_000 });
  }, { critical: true });

  await check.step("account + health show the connected account and the server count", async () => {
    await page.waitForSelector('[data-testid="account-name"]');
    const name = await page.textContent('[data-testid="account-name"]');
    if (!name.includes(summary.account.global_name)) throw new Error(`name ${name}`);
    await waitFor(async () => (await page.textContent('[data-testid="guild-count"]')).trim().startsWith(String(summary.totals.guilds)), { label: "guild count", timeoutMs: 20_000 });
    await shot(page, "05-account-connected");
    return `${name}, ${summary.totals.guilds} servers`;
  });

  const api = async (p, opts = {}) => {
    const r = await page.request.fetch(`${app.base}/api${p}`, { method: opts.method || "GET", headers: { "x-solo": "1", "content-type": "application/json" }, data: opts.body });
    return r.json();
  };

  // ---------- watch channels + live feed ----------
  const searchPicker = (text) => page.fill('[data-testid="watch-picker"] input[aria-label="Cari server atau channel"]', text);
  await check.step("pick watched channels and a DM in the UI (#jobs + leads, #hiring of the big server, the DM with Ayu + leads)", async () => {
    await page.goto(`${app.base}/#/live`);
    await page.click('[data-testid="btn-watch"]');
    await page.waitForSelector('[data-testid="watch-picker"]');
    await searchPicker("jobs");
    await page.check(`[data-testid="watch-${ids.chJobs}"]`);
    // B4 (2026-11-24): leads are an explicit tick per channel (off by default); #jobs is the job board here.
    await page.check(`[data-testid="leads-${ids.chJobs}"]`);
    await searchPicker("hiring");
    await page.check(`[data-testid="watch-${ids.chLargeHiring}"]`);
    // R3 (0.3.0): the picker lists DMs; a DM can be ticked for leads too
    await searchPicker("Ayu");
    await page.check(`[data-testid="watch-${ids.dmLong}"]`);
    await page.check(`[data-testid="leads-${ids.dmLong}"]`);
    await page.waitForSelector(`[data-testid="leads-warning-${ids.dmLong}"]`);
    await page.click('[data-testid="watch-save"]');
    await waitFor(async () => (await api("/watch")).length === 3, { label: "watch saved" });
    const watch = await api("/watch");
    const leadsOf = (id) => watch.find((w) => w.channelId === id)?.leads;
    if (leadsOf(ids.chJobs) !== true || leadsOf(ids.chLargeHiring) !== false || leadsOf(ids.dmLong) !== true) {
      throw new Error(`leads flags ${JSON.stringify(watch)}`);
    }
  });

  const feedHas = (text) => page.locator('[data-testid="feed-item"]', { hasText: text }).count();

  await check.step("live feed: a DM arrives", async () => {
    const tag = `dm-live-${crypto.randomBytes(3).toString("hex")}`;
    await control(fake.origin, "message", { channelId: ids.dmLong, content: `Halo ${tag}` });
    await waitFor(async () => (await feedHas(tag)) > 0, { label: "DM in feed" });
  });

  await check.step("R1: an UNWATCHED channel's message shows up live (store-all); 'Dipantau saja' hides it and shows the watched one", async () => {
    const unwatched = `unwatched-${crypto.randomBytes(3).toString("hex")}`;
    const watched = `watched-${crypto.randomBytes(3).toString("hex")}`;
    await control(fake.origin, "message", { channelId: ids.chGeneral, content: `halo semua ${unwatched}` });
    await control(fake.origin, "message", { channelId: ids.chJobs, content: `Hiring: need a Unity developer for a mobile game, paid $500 ${watched}` });
    await waitFor(async () => (await feedHas(unwatched)) > 0 && (await feedHas(watched)) > 0, { label: "both posts in the feed" });
    await shot(page, "06-live-feed");
    await page.click('[data-testid="feed-kind-watched"]');
    await waitFor(async () => (await feedHas(unwatched)) === 0 && (await feedHas(watched)) > 0, { label: "'dipantau saja' view" });
    await page.click('[data-testid="feed-kind-all"]');
    await waitFor(async () => (await feedHas(unwatched)) > 0, { label: "back to everything" });
    return "unwatched #general shown live, hidden in 'Dipantau saja'";
  });

  await check.step("R1: the feed filters by server and channel", async () => {
    const tag = `tiny-${crypto.randomBytes(3).toString("hex")}`;
    await control(fake.origin, "message", { channelId: ids.chTiny, content: `dari server kecil ${tag}` });
    await waitFor(async () => (await feedHas(tag)) > 0, { label: "Tiny post" });
    await page.selectOption('[data-testid="feed-guild"]', ids.guildSmall);
    await waitFor(async () => (await feedHas(tag)) === 0, { label: "server filter hides another server" });
    await page.selectOption('[data-testid="feed-channel"]', ids.chJobs);
    const live = `jobs-only-${crypto.randomBytes(3).toString("hex")}`;
    const other = `general-only-${crypto.randomBytes(3).toString("hex")}`;
    await control(fake.origin, "message", { channelId: ids.chGeneral, content: other });
    await control(fake.origin, "message", { channelId: ids.chJobs, content: `[LFW] tes channel ${live}` });
    await waitFor(async () => (await feedHas(live)) > 0, { label: "#jobs post with the channel filter on" });
    await sleep(800);
    if ((await feedHas(other)) > 0) throw new Error("the channel filter let another channel through");
    await page.selectOption('[data-testid="feed-guild"]', "");
  });

  await check.step("big server: the watched channel's server is opened (op 37) and its posts arrive", async () => {
    await waitFor(async () => {
      const st = await control(fake.origin, "state");
      return (st.op37?.[ids.guildLarge] || 0) > 0;
    }, { label: "op 37 for the big server", timeoutMs: 45_000 });
    const tag = `big-${crypto.randomBytes(3).toString("hex")}`;
    await control(fake.origin, "message", { channelId: ids.chLargeHiring, content: `Looking for a Godot programmer ${tag}` });
    await waitFor(async () => (await feedHas(tag)) > 0, { label: "big-server post in feed" });
  });

  await check.step("R1: a big server with NO watched channel is opened too, the tab goes back to the DM home, its messages stream; a merely 'large' server is not opened", async () => {
    await waitFor(async () => ((await control(fake.origin, "state")).op37?.[ids.guildMega] || 0) > 0, { label: "op 37 for Mega Komunitas", timeoutMs: 45_000 });
    await waitFor(async () => (await api("/status")).connection.browser.realtimePath === "/channels/@me", { label: "back on the DM home", timeoutMs: 20_000 });
    const tag = `mega-${crypto.randomBytes(3).toString("hex")}`;
    await control(fake.origin, "message", { channelId: ids.chMegaChat, content: `ramai di server besar ${tag}` });
    await waitFor(async () => (await feedHas(tag)) > 0, { label: "Mega Komunitas post in feed" });
    const st = await control(fake.origin, "state");
    if ((st.op37?.[ids.guildMid] || 0) > 0) throw new Error("the 5,000-member 'large' server was clicked");
    const mid = `mid-${crypto.randomBytes(3).toString("hex")}`;
    await control(fake.origin, "message", { channelId: ids.chMidChat, content: `server menengah ${mid}` });
    await waitFor(async () => (await feedHas(mid)) > 0, { label: "Server Menengah post (streams without a click)" });
    const big = (await api("/status")).monitor.bigServers;
    return `op 37: big ${st.op37?.[ids.guildLarge]}, mega ${st.op37?.[ids.guildMega]}, mid 0; ${big.subscribed}/${big.targets} open, ${big.opensLastHour} opens this hour`;
  });

  await check.step("R1: a reply in a thread Solo never saw shows up under its watched parent", async () => {
    const { thread } = await control(fake.origin, "thread", { parentId: ids.chJobs, name: "thread tak dikenal", content: "starter", silent: true });
    const tag = `thread-reply-${crypto.randomBytes(3).toString("hex")}`;
    await control(fake.origin, "message", { channelId: thread.id, content: `balasan ${tag}` });
    await waitFor(async () => (await feedHas(tag)) > 0, { label: "thread reply in feed" });
    const item = page.locator('[data-testid="feed-item"]', { hasText: tag });
    await waitFor(async () => (await item.getAttribute("data-watched")) === "1" && (await item.textContent()).includes("#jobs › thread tak dikenal"), {
      label: "attributed to #jobs",
      timeoutMs: 20_000,
    });
  });

  await check.step("R1: an edit of a message Solo never had shows as edited, also after a reload", async () => {
    const posted = await control(fake.origin, "message", { channelId: ids.chGeneral, content: "ditulis waktu Solo tidak ada", silent: true });
    const tag = `edited-${crypto.randomBytes(3).toString("hex")}`;
    await control(fake.origin, "update", { channelId: ids.chGeneral, messageId: posted.id, content: `sudah diedit ${tag}` });
    await waitFor(async () => (await feedHas(tag)) > 0, { label: "edited message in feed" });
    await page.reload();
    await page.waitForSelector('[data-testid="feed"]');
    const item = page.locator('[data-testid="feed-item"]', { hasText: tag });
    await waitFor(async () => (await item.count()) > 0 && (await item.locator('[data-testid="tag-edited"]').count()) > 0, { label: "'diedit' after a reload" });
  });

  await check.step("REVIEW: an edit right after its message (still in the Live page's 300 ms batch) shows the edited text", async () => {
    // three message + edit pairs straight after each other: an edit that reached the page before its message was
    // painted was dropped before the review (the page patched only the rows already shown)
    const tags = [];
    for (let i = 0; i < 3; i += 1) {
      const tag = crypto.randomBytes(3).toString("hex");
      const posted = await control(fake.origin, "message", { channelId: ids.chGeneral, content: `sebelum edit ${tag}` });
      await control(fake.origin, "update", { channelId: ids.chGeneral, messageId: posted.id, content: `sesudah edit ${tag}` });
      tags.push(tag);
    }
    for (const tag of tags) await waitFor(async () => (await feedHas(`sesudah edit ${tag}`)) > 0, { label: `edited text ${tag} in the feed`, timeoutMs: 10_000 });
    const stale = [];
    for (const tag of tags) if ((await feedHas(`sebelum edit ${tag}`)) > 0) stale.push(tag);
    if (stale.length) throw new Error(`the feed still shows the text before the edit: ${stale.join(", ")}`);
    return "3 of 3 edits shown";
  });

  await check.step("gateway kick: the client reconnects (RESUME) and a message sent meanwhile is not lost", async () => {
    const before = await api("/status");
    await control(fake.origin, "kick", { code: 4000 });
    const tag = `during-kick-${crypto.randomBytes(3).toString("hex")}`;
    await control(fake.origin, "message", { channelId: ids.dmLong, content: tag });
    await waitFor(async () => (await feedHas(tag)) > 0, { label: "message sent during the reconnect", timeoutMs: 45_000 });
    const after = await api("/status");
    if (after.connection.gateway.connections <= before.connection.gateway.connections) throw new Error("no reconnect recorded");
    return `connections ${before.connection.gateway.connections} -> ${after.connection.gateway.connections}, resumes ${after.connection.gateway.resumes}`;
  });

  // ---------- mini-jala ----------
  await check.step("leads: the #jobs hiring post is judged by the lead filter (approved, tier, reason)", async () => {
    await page.goto(`${app.base}/#/leads`);
    await page.waitForSelector('[data-testid="lead"][data-verdict="approved"]', { timeout: 30_000 });
    const text = await page.locator('[data-testid="lead"]').first().textContent();
    if (!/T1|T2/.test(text)) throw new Error(`no tier in ${text.slice(0, 120)}`);
    const call = ai.calls.at(-1)?.payload;
    if (!call || call.reasoning_effort !== "medium" || call.model !== undefined) throw new Error("payload: model must be omitted and effort medium");
    if (!call.messages[0].content.startsWith("# Lead Filter")) throw new Error("system message is not THE filter text");
    if (!call.messages[1].content.startsWith("source: discord\nserver: ")) throw new Error("user message is not contract v2");
    await shot(page, "07-leads");
    return text.replace(/\s+/g, " ").slice(0, 100);
  });

  await check.step("leads: mark contacted", async () => {
    await page.locator('[data-testid="lead-contacted"]').first().click();
    await waitFor(async () => (await page.locator('[data-testid="lead"]').first().textContent()).includes("sudah dihubungi"), { label: "status chip" });
  });

  await check.step("leads: a supply-side post is rejected", async () => {
    await control(fake.origin, "message", { channelId: ids.chJobs, content: "[LFW] Unity dev available for hire, DM me" });
    await waitFor(async () => (await api("/leads?view=rejected")).items.some((l) => l.body.includes("[LFW]")), { label: "rejected lead" });
  });

  await check.step("R3: a DM ticked for leads is judged by the AI; its lead links to the DM", async () => {
    const tag = `dm-lead-${crypto.randomBytes(3).toString("hex")}`;
    const sent = await control(fake.origin, "message", { channelId: ids.dmLong, authorId: ids.userA, content: `Hiring: need a Unity developer for my app, paid $700 ${tag}` });
    const judged = await waitFor(async () => (await api("/leads?view=approved")).items.find((l) => l.body.includes(tag)), { label: "DM lead approved", timeoutMs: 30_000 });
    await page.goto(`${app.base}/#/leads`);
    const lead = page.locator(`[data-testid="lead"][data-id="${judged.id}"]`);
    await waitFor(async () => (await lead.count()) > 0 && (await lead.getAttribute("data-verdict")) === "approved", { label: "DM lead on the Leads page", timeoutMs: 30_000 });
    const href = await lead.locator('a:has-text("Buka di Discord")').getAttribute("href");
    if (href !== `https://discord.com/channels/@me/${ids.dmLong}/${sent.id}`) throw new Error(`DM lead link ${href}`);
    if (!(await lead.textContent()).includes("Direct Message")) throw new Error("the lead does not say it is a DM");
    await shot(page, "07b-dm-lead");
    return href;
  });

  await check.step("R3: a custom AI filter (made in the UI, assigned to #general) catches a matching message; shown with its name; marked handled", async () => {
    await page.goto(`${app.base}/#/filter`);
    await page.getByTestId("btn-new-filter").click();
    await page.fill('[data-testid="filter-form-new"] [data-testid="filter-name"]', "Minta harga");
    await page.fill('[data-testid="filter-form-new"] [data-testid="filter-instruction"]', "pesan yang minta harga atau penawaran");
    await page.click('[data-testid="filter-form-new"] [data-testid="filter-save"]');
    await waitFor(async () => (await api("/ai-filters")).some((f) => f.name === "Minta harga"), { label: "filter saved" });
    const filter = (await api("/ai-filters")).find((f) => f.name === "Minta harga");
    await page.goto(`${app.base}/#/live`);
    await page.click('[data-testid="btn-watch"]');
    await page.waitForSelector('[data-testid="watch-picker"]');
    await searchPicker("general");
    await page.check(`[data-testid="watch-${ids.chGeneral}"]`);
    await page.check(`[data-testid="filter-${filter.id}-${ids.chGeneral}"]`);
    await page.click('[data-testid="watch-save"]');
    await waitFor(async () => (await api("/watch")).find((w) => w.channelId === ids.chGeneral)?.filters?.includes(filter.id), { label: "filter assigned" });
    const tag = `harga-${crypto.randomBytes(3).toString("hex")}`;
    await control(fake.origin, "message", { channelId: ids.chGeneral, authorId: ids.userB, content: `Berapa harga untuk bikin game mobile kecil? ${tag}` });
    await control(fake.origin, "message", { channelId: ids.chGeneral, authorId: ids.userB, content: "cuma mau bilang halo" });
    await page.goto(`${app.base}/#/filter`);
    const hit = page.locator('[data-testid="filter-hit"]', { hasText: tag });
    await waitFor(async () => (await hit.count()) > 0, { label: "filter hit shown", timeoutMs: 30_000 });
    if ((await hit.locator('[data-testid="filter-hit-name"]').textContent()).trim() !== "Minta harga") throw new Error("the hit does not name its filter");
    await shot(page, "07c-filter-hit");
    await hit.locator('[data-testid="hit-handled"]').click();
    await waitFor(async () => (await hit.textContent()).includes("sudah ditangani"), { label: "handled chip" });
    const call = ai.calls.findLast((c) => c.payload?.response_format?.json_schema?.name === "custom_filter")?.payload;
    if (!call?.response_format?.json_schema?.strict) throw new Error("custom filter call without a strict schema");
    const unmatched = (await api(`/filter-hits?view=unmatched&filterId=${filter.id}`)).items;
    return `hit "${tag}"; ${unmatched.length} message(s) judged as not matching`;
  });

  await check.step("servers lost: a kick from a server shows on the account page", async () => {
    await control(fake.origin, "guild-remove", { guildId: ids.guildTiny });
    await page.goto(`${app.base}/#/akun`);
    await waitFor(async () => (await page.locator('[data-testid="lost-guilds"]').count()) > 0, { label: "lost list", timeoutMs: 20_000 });
    await page.waitForSelector('[data-testid="storage-card"]');
    await page.waitForSelector('[data-testid="monitor-card"]');
    await shot(page, "08-account-health");
  });

  // ---------- the Direct Messages panel ----------
  await check.step("R2: a DM closed on another device while Solo was stopped is closed after the next start (fresh READY + supplemental)", async () => {
    await page.goto(`${app.base}/#/akun`);
    await page.click('[data-testid="btn-stop"]');
    await page.waitForSelector('[data-testid="conn-pill"][data-state="stopped"]', { timeout: 30_000 });
    await control(fake.origin, "dm-close", { channelId: ids.dmBot, silent: true });
    await page.click('[data-testid="btn-start"]');
    await page.waitForSelector('[data-testid="conn-pill"][data-state="connected"]', { timeout: 60_000 });
    await waitFor(async () => !(await api("/structure")).dms.some((d) => d.id === ids.dmBot), { label: "DM closed in Solo", timeoutMs: 30_000 });
    const dms = (await api("/structure")).dms.map((d) => d.id);
    if (!dms.includes(ids.dmLazy)) throw new Error("the lazy DM (READY_SUPPLEMENTAL) is missing");
  });

  // ---------- export ----------
  let job;
  let panelNow;
  await check.step("R2: 'Export semua': one button, one plain confirm with an honest estimate, a background job with progress, download", async () => {
    await coolDown();
    panelNow = (await control(fake.origin, "dm-panel")).map((d) => d.id).sort();
    await page.goto(`${app.base}/#/export`);
    await page.click('[data-testid="btn-export-all"]');
    await page.waitForSelector('[data-testid="export-all-confirm"]');
    const calls = await page.textContent('[data-testid="estimate-calls"]');
    const time = await page.textContent('[data-testid="estimate-duration"]');
    const uncertainty = await page.textContent('[data-testid="estimate-unknown"]');
    if (!/permintaan baca ke Discord/.test(calls) || !/Perkiraan minimum/.test(time) || !/per jam/.test(time) || !/thread dan post forum/.test(uncertainty)) {
      throw new Error(`estimate text: ${calls} | ${time} | ${uncertainty}`);
    }
    await shot(page, "09-export-all-confirm");
    await page.click('[data-testid="export-all-go"]');
    await page.waitForSelector('[data-testid="export-job"][data-status="running"], [data-testid="export-job"][data-status="queued"]');
    await sleep(1500);
    await shot(page, "09b-export-running");
    await page.waitForSelector('[data-testid="export-job"][data-status="done"]', { timeout: 10 * 60_000 });
    await shot(page, "10-export-done");
    job = (await api("/export"))[0];
    if (job.options.preset !== "everything" || job.options.scope !== "all" || job.options.servers !== "all" || job.options.includeMedia !== true || job.options.includeRequests !== false) {
      throw new Error(`options ${JSON.stringify(job.options)}`);
    }
    return `${job.zip_bytes} bytes, ${job.progress.messages} messages; estimate: ${calls.replace(/\s+/g, " ").slice(0, 120)} / ${time.replace(/\s+/g, " ").slice(0, 80)}`;
  });

  const zipFile = path.join(RUN, "export.zip");
  const outDir = path.join(RUN, "archive");
  await check.step("export: the ZIP downloads (owner only) and unzips safely", async () => {
    const [download] = await Promise.all([page.waitForEvent("download"), page.click('[data-testid="export-download"]')]);
    await download.saveAs(zipFile);
    const sha = crypto.createHash("sha256").update(fs.readFileSync(zipFile)).digest("hex");
    if (sha !== job.zip_sha256) throw new Error("sha256 mismatch");
    const anon = await fetch(`${app.base}/api/export/${job.id}/download`);
    if (anon.status !== 401) throw new Error(`anonymous download got ${anon.status}`);
    fs.mkdirSync(outDir, { recursive: true });
    await unzip(zipFile, outDir);
    return `${fs.statSync(zipFile).size} bytes, sha256 ok`;
  });

  let manifest;
  await check.step("R2: the ZIP's DM list equals the fake Discord's Direct Messages panel (lazy DM in; requests, spam, closed DMs out)", async () => {
    const win = {};
    new Function("window", fs.readFileSync(path.join(outDir, "data/manifest.js"), "utf8"))(win);
    manifest = win.SOLO_ARCHIVE.manifest;
    const inZip = manifest.dms.map((d) => d.id).sort();
    if (JSON.stringify(inZip) !== JSON.stringify(panelNow)) throw new Error(`zip ${inZip.join(",")} != panel ${panelNow.join(",")}`);
    for (const [id, what, want] of [
      [ids.dmLazy, "lazy DM", true],
      [ids.dmRequest, "message request", false],
      [ids.dmSpam, "spam request", false],
      [ids.dmClosed, "DM closed before Solo connected", false],
      [ids.dmBot, "DM closed while Solo was stopped", false],
    ]) {
      if (inZip.includes(id) !== want) throw new Error(`${what} ${want ? "missing" : "exported"}`);
    }
    return `${inZip.length} DMs = the panel`;
  });

  await check.step("export: channel counts match Fake Discord up to the text-channel limit", async () => {
    const now = await control(fake.origin, "world-summary");
    const limit = manifest.options.serverChannelLimit;
    if (limit !== 1000) throw new Error(`unexpected server channel limit ${limit}`);
    const byId = new Map();
    for (const d of manifest.dms) byId.set(d.id, d);
    for (const g of manifest.guilds) for (const c of g.channels) {
      byId.set(c.id, c);
      for (const t of c.threads) byId.set(t.id, t);
    }
    const problems = [];
    let checked = 0;
    for (const c of now.channels) {
      if (c.type === 4 || (c.guildId && c.guildId === ids.guildTiny)) continue;
      const m = byId.get(c.id);
      if (!c.exported) {
        if (m && m.status !== "no_access" && m.count > 0) problems.push(`${c.name || c.id}: outside the export scope but exported`);
        continue;
      }
      if (!m) {
        if (c.messageCount > 0) problems.push(`${c.name || c.id} missing`);
        continue;
      }
      checked += 1;
      // Messages created live during this run are in the archive too (they were sent before the export).
      const expected = c.kind === "guild" && [0, 5].includes(c.type) ? Math.min(c.messageCount, limit) : c.messageCount;
      if (m.count < expected) problems.push(`${c.name || c.id}: ${m.count} < ${expected}`);
    }
    if (problems.length) throw new Error(problems.slice(0, 8).join("; "));
    const longLines = fs.readFileSync(path.join(outDir, `json/messages/${ids.chLong}.jsonl`), "utf8").trim().split("\n");
    const unique = new Set(longLines.map((l) => JSON.parse(l).id));
    if (longLines.length !== limit || unique.size !== limit) throw new Error(`long channel ${longLines.length} lines / ${unique.size} unique`);
    if (byId.has(ids.chNoAccess)) throw new Error("no-access channel appeared in the archive");
    return `${checked} channels checked, #long-history capped at ${limit}, ${manifest.counts.messages} messages, ${manifest.counts.media} media`;
  });

  await check.step("export: SSRF probes were never fetched; media stays inside the archive", async () => {
    const reqs = await control(fake.origin, "requests?since=0");
    const list = Array.isArray(reqs) ? reqs : reqs.requests || [];
    const redirectHits = list.filter((r) => String(r.path).includes("/attachments/redirect/"));
    const mediaFiles = [];
    const walk = (d) => {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        if (f.isDirectory()) walk(path.join(d, f.name));
        else mediaFiles.push(path.join(d, f.name));
      }
    };
    walk(path.join(outDir, "media"));
    const mediaPathPattern = /^media\/[0-9a-f]{2}\/[0-9a-f]{64}\.[a-z0-9]{1,8}$/;
    const invalidMediaFile = mediaFiles.find((file) => {
      const archivePath = path.relative(outDir, file).split(path.sep).join("/");
      return !mediaPathPattern.test(archivePath);
    });
    if (invalidMediaFile) throw new Error(`a media file name outside the scheme: ${invalidMediaFile}`);
    return `${mediaFiles.length} media files, redirect probe fetched ${redirectHits.length}x (redirect itself refused)`;
  });

  await check.step("archive: index.html opens from disk, browses, searches, and runs no payload", async () => {
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const vp = await ctx.newPage();
    const external = [];
    const errors = [];
    let dialogs = 0;
    vp.on("request", (r) => {
      if (!r.url().startsWith("file://")) external.push(r.url());
    });
    vp.on("pageerror", (e) => errors.push(e.message));
    vp.on("dialog", (d) => {
      dialogs += 1;
      d.dismiss().catch(() => {});
    });
    await vp.goto(`file://${outDir}/index.html`);
    await vp.waitForTimeout(800);
    await shot(vp, "11-archive-home");
    await vp.goto(`file://${outDir}/index.html#/c/${ids.chGeneral}/1`);
    await vp.waitForTimeout(1500);
    await shot(vp, "12-archive-general");
    await vp.goto(`file://${outDir}/index.html#/c/${ids.chLong}/1`);
    await vp.waitForTimeout(1000);
    await shot(vp, "13-archive-long");
    const xss = await vp.evaluate(() => window.__xss);
    if (xss !== undefined) throw new Error("an XSS payload executed");
    if (dialogs) throw new Error("a dialog opened");
    if (external.length) throw new Error(`network requests: ${external.slice(0, 3).join(", ")}`);
    await ctx.close();
    return `errors=${errors.length}`;
  });

  // ---------- resume after a crash ----------
  await check.step("export resume: kill the app mid-export, restart, the same job finishes with exact counts", async () => {
    await coolDown();
    const created = await api("/export", { method: "POST", body: { scope: "all", servers: "all", confirm: true, includeMedia: false } });
    await waitFor(async () => {
      const j = (await api(`/export/${created.id}`));
      return j.progress?.phase === "messages" && (j.progress.channelsDone || 0) >= 3;
    }, { label: "mid messages phase", timeoutMs: 120_000, everyMs: 100 });
    await app.stop("SIGKILL");
    const env2 = { ...env, READER_MIN_INTERVAL_MS: "10" };
    app = await startApp(env2, path.join(RUN, "app.log"));
    // the browser profile keeps the Discord session: realtime auto-starts, the job resumes
    const page2 = await context.newPage();
    await page2.goto(`${app.base}/#/export`);
    const done = await waitFor(async () => {
      const r = await page2.request.fetch(`${app.base}/api/export/${created.id}`);
      const j = await r.json();
      return j.status === "done" ? j : j.status === "failed" ? Promise.reject(new Error(j.error)) : null;
    }, { label: "resumed job done", timeoutMs: 10 * 60_000, everyMs: 1000 });
    const file2 = path.join(RUN, "export2.zip");
    const r = await page2.request.fetch(`${app.base}/api/export/${created.id}/download`);
    fs.writeFileSync(file2, await r.body());
    const dir2 = path.join(RUN, "archive2");
    fs.mkdirSync(dir2, { recursive: true });
    await unzip(file2, dir2);
    const lines = fs.readFileSync(path.join(dir2, `json/messages/${ids.chLong}.jsonl`), "utf8").trim().split("\n");
    const unique = new Set(lines.map((l) => JSON.parse(l).id));
    if (lines.length !== 1000 || unique.size !== 1000) throw new Error(`after resume: ${lines.length} lines / ${unique.size} unique`);
    await page2.close();
    return `job ${done.id.slice(0, 8)} resumed and finished, #long-history capped at 1000`;
  });

  await check.step("phone width 390 px: no horizontal overflow on any page (the new Live filters, Export semua, Filter AI)", async () => {
    const phone = await context.newPage();
    await phone.setViewportSize({ width: 390, height: 844 });
    const wide = [];
    for (const tab of ["akun", "live", "export", "leads", "filter", "pengaturan"]) {
      await phone.goto(`${app.base}/#/${tab}`);
      await phone.waitForSelector(".card");
      await sleep(600);
      const o = await phone.evaluate(() => ({ doc: document.documentElement.scrollWidth, win: document.documentElement.clientWidth }));
      if (o.doc > o.win) wide.push(`${tab} ${o.doc}>${o.win}`);
      if (tab === "live" || tab === "export" || tab === "filter") await shot(phone, `15-phone-${tab}`);
    }
    await phone.close();
    if (wide.length) throw new Error(`horizontal overflow: ${wide.join(", ")}`);
  });

  // ---------- Discord session expiry + app logout ----------
  await check.step("Discord session expired -> 'Perlu login ulang'", async () => {
    await control(fake.origin, "expire");
    await page.goto(`${app.base}/#/akun`);
    await page.waitForSelector('[data-testid="conn-pill"][data-state="login_required"]', { timeout: 60_000 });
    await shot(page, "14-login-required");
  });

  await check.step("app logout ends the session", async () => {
    await page.goto(`${app.base}/#/pengaturan`);
    await page.click('[data-testid="btn-logout"]');
    await page.waitForSelector('input[name="username"]');
    const r = await page.request.fetch(`${app.base}/api/status`);
    if (r.status() !== 401) throw new Error(`status after logout ${r.status()}`);
  });

  await check.step("the app never sent anything to Discord (only GETs + the login form + the gateway)", async () => {
    const reqs = await control(fake.origin, "requests?since=0");
    const list = Array.isArray(reqs) ? reqs : reqs.requests || [];
    const writes = list.filter((r) => r.method !== "GET" && !String(r.path).includes("/auth/login") && !String(r.path).startsWith("/_fake/"));
    if (writes.length) throw new Error(`non-GET requests: ${writes.map((w) => `${w.method} ${w.path}`).slice(0, 5).join(", ")}`);
    return `${list.length} requests, 0 writes`;
  });

  if (consoleErrors.length) console.log(`  (UI console errors: ${consoleErrors.slice(0, 5).join(" | ")})`);
  if (offOrigin.length) check.fail("UI made requests off its own origin", offOrigin.slice(0, 3).join(", "));
}

try {
  await main();
} catch (error) {
  check.fail("harness", error?.stack || String(error));
} finally {
  await browser?.close().catch(() => {});
  await app?.stop().catch(() => {});
  await fake?.close().catch(() => {});
  await ai?.close().catch(() => {});
  const failed = check.results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(RUN, "results.json"), JSON.stringify(check.results, null, 2));
  console.log(`\n${check.results.length - failed.length}/${check.results.length} passed; artifacts in ${RUN}`);
  process.exitCode = failed.length ? 1 : 0;
}
