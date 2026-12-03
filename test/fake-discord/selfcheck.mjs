#!/usr/bin/env node
// End-to-end self check of the fake Discord (test only) with a real HEADLESS Chromium (Patchright).
// Run from the repo: node test/fake-discord/selfcheck.mjs   -> one PASS line per step, exit 0 when all pass.
// It lowers its own priority to nice 19 (the browser inherits it), waits while the CPU package is above 85 C and runs
// one browser only. Nothing here ever touches the real Discord: every URL is the fake's own 127.0.0.1 origin.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "patchright";
import { CREDENTIALS, startFakeDiscord } from "./index.mjs";
import { tapGateway } from "./tap.mjs";

const T0 = Date.now();
let assertions = 0;
let step = 0;
let fake = null;
let context = null;
let profileDir = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (value) => JSON.stringify(value);
const assert = (condition, message) => {
  assertions += 1;
  if (!condition) throw new Error(`assertion failed: ${message}`);
};
const eq = (actual, expected, message) =>
  assert(json(actual) === json(expected), `${message} (got ${json(actual)}, want ${json(expected)})`);
const pass = (n, text) => console.log(`PASS ${n} ${text}`);
const elapsed = () => `${((Date.now() - T0) / 1000).toFixed(1)} s`;

function cpuPackageTemp() {
  try {
    const out = execFileSync("sensors", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const match = /Package id 0:\s*\+?([\d.]+)/.exec(out);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

async function waitUntilCool() {
  for (let i = 0; i < 15; i += 1) {
    const temp = cpuPackageTemp();
    if (temp === null || temp <= 85) return temp;
    console.log(`[selfcheck] CPU package ${temp} C is above 85 C, waiting 60 s before starting the browser`);
    await sleep(60_000);
  }
  throw new Error("CPU package stayed above 85 C for 15 minutes");
}

async function waitFor(check, label, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timeout waiting for ${label}`);
    await sleep(100);
  }
}

/** The engine's clickGuildInRealtimePage (upstream discord-browser.js 1691-1768), the in-page part verbatim. */
async function clickGuildLikeEngine(page, guildId, maxScrollSteps = 60) {
  await page
    .waitForSelector('[data-list-id="guildsnav"], [aria-label="Servers"], nav[aria-label="Servers"]', { timeout: 5000 })
    .catch(() => {});
  for (let scrollStep = 0; scrollStep <= maxScrollSteps; scrollStep += 1) {
    const result = await page.evaluate(
      ({ targetGuildId, scrollStep: stepIndex }) => {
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
        const nextTop = stepIndex === 0 ? 0 : Math.min(maxTop, currentTop + Math.max(1, scroller.clientHeight * 0.8));
        if (stepIndex > 0 && (currentTop >= maxTop || nextTop === currentTop)) {
          return { clicked: false, done: true, reason: "guild_not_found" };
        }
        if (typeof scroller.scrollTo === "function") scroller.scrollTo({ top: nextTop, behavior: "instant" });
        else scroller.scrollTop = nextTop;
        return { clicked: false, done: false, reason: null };
      },
      { targetGuildId: guildId, scrollStep }
    );
    if (result?.clicked) {
      await page.waitForTimeout(250);
      return { clicked: true, steps: scrollStep };
    }
    if (result?.done) return { clicked: false, reason: result.reason };
    await page.waitForTimeout(100);
  }
  return { clicked: false, reason: "guild_scroll_limit_reached" };
}

/** fetch() inside the page with the page's own token (the app's reader does its GETs this way). */
const pageFetch = (page, url, { auth = true } = {}) =>
  page.evaluate(
    async ({ target, withAuth }) => {
      const token = JSON.parse(localStorage.getItem("token") || "null");
      const res = await fetch(target, { headers: withAuth && token ? { Authorization: token } : {} });
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      return { status: res.status, body };
    },
    { target: url, withAuth: auth }
  );

/** Page through a channel inside the page: "after" (from after=0, oldest first) or "before" (newest first). */
const pageThrough = (page, channelId, direction) =>
  page.evaluate(
    async ({ channel, mode }) => {
      const authorization = JSON.parse(localStorage.getItem("token"));
      const out = [];
      let cursor = mode === "after" ? "0" : null;
      let pages = 0;
      let newestFirst = true;
      for (;;) {
        const query = mode === "after" ? `after=${cursor}` : cursor ? `before=${cursor}` : "";
        const res = await fetch(`/api/v9/channels/${channel}/messages?limit=100&${query}`, {
          headers: { Authorization: authorization },
        });
        if (res.status !== 200) return { error: res.status };
        const list = await res.json();
        pages += 1;
        if (!list.length) break;
        for (let i = 1; i < list.length; i += 1) {
          if (!(BigInt(list[i - 1].id) > BigInt(list[i].id))) newestFirst = false;
        }
        if (mode === "after") {
          const ascending = list.map((m) => m.id).reverse();
          out.push(...ascending);
          cursor = ascending[ascending.length - 1];
          if (list.length < 100) break;
        } else {
          out.push(...list.map((m) => m.id));
          cursor = list[list.length - 1].id;
        }
      }
      return { ids: out, pages, newestFirst };
    },
    { channel: channelId, mode: direction }
  );

async function main() {
  try {
    os.setPriority(19);
  } catch {
    // keep the default priority if lowering it is not allowed
  }
  const watchdog = setTimeout(() => {
    console.log(`FAIL ${step} watchdog: the self check took more than 6 minutes`);
    process.exit(1);
  }, 360_000);

  // 1. -------------------------------------------------------------------------------------------- start the fake
  step = 1;
  fake = await startFakeDiscord({ port: 0, seed: 1 });
  const { origin, control, world, port } = fake;
  const summary = world.summary();
  const { ids, totals } = summary;
  assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin), "origin is http://127.0.0.1:<port>");
  eq((await fetch(`${origin}/login`)).status, 200, "GET /login");
  eq(summary.channels.find((c) => c.id === ids.chLong).messageCount, 3000, "#long-history has 3,000 messages");
  pass(1, `fake Discord on ${origin} (seed 1, ${totals.guilds} guilds, ${totals.messages} msgs, ${summary.buildMs}ms)`);

  // 2. ------------------------------------------------------------------------------ headless browser -> /login
  step = 2;
  const temp = await waitUntilCool();
  profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-discord-selfcheck-"));
  context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    viewport: { width: 1280, height: 800 },
  });
  const page = context.pages()[0] || (await context.newPage());
  const tap = tapGateway(page);
  const got = (label, predicate, options = {}) => tap.waitForReceived(predicate, { label, ...options });
  const sent = (label, predicate, options = {}) => tap.waitForSent(predicate, { label, timeoutMs: 15_000, ...options });
  const created = (id) => (m) => m.t === "MESSAGE_CREATE" && m.d.id === id;
  const api = (url, options) => pageFetch(page, url, options);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error" && /\[fake-discord\]/.test(message.text())) pageErrors.push(message.text());
  });
  await page.goto(`${origin}/channels/@me`, { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForURL(/\/login$/, { timeout: 10_000 });
  pass(2, `headless Chromium (CPU ${temp ?? "?"} C at start, nice 19): /channels/@me without a token lands on /login`);

  // 3. ------------------------------------------------------------- credentials + captcha by normalized coordinates
  step = 3;
  const loginStarted = Date.now();
  await page.waitForSelector('body[data-state="ready"]', { timeout: 10_000 });
  const vp = page.viewportSize();
  const clickAt = (x, y) => page.mouse.click(Math.round(vp.width * x), Math.round(vp.height * y));
  const centreOf = async (selector) => {
    const box = await page.locator(selector).boundingBox();
    const x = (box.x + box.width / 2) / vp.width;
    const y = (box.y + box.height / 2) / vp.height;
    return { x, y, w: box.width, h: box.height };
  };
  for (const [selector, x, y] of [
    ['input[name="email"]', 0.5, 0.35],
    ['input[name="password"]', 0.5, 0.45],
    ["#submit", 0.5, 0.55],
  ]) {
    const c = await centreOf(selector);
    assert(Math.abs(c.x - x) < 0.005 && Math.abs(c.y - y) < 0.005, `${selector} centred at (${x}, ${y}): ${json(c)}`);
    assert(c.w === 320 && c.h === 40, `${selector} is 320x40, got ${c.w}x${c.h}`);
  }
  eq(await page.locator("#submit").textContent(), "Log In", "button text");
  await clickAt(0.5, 0.35);
  await page.keyboard.type(CREDENTIALS.email, { delay: 3 });
  await clickAt(0.5, 0.45);
  await page.keyboard.type("not the password", { delay: 3 });
  await clickAt(0.5, 0.55);
  await page.getByText("Login or password is invalid.", { exact: true }).waitFor({ timeout: 5000 });
  eq(await page.inputValue('input[name="email"]'), CREDENTIALS.email, "email typed into the email field");
  await clickAt(0.5, 0.45);
  await page.keyboard.press("Control+A");
  await page.keyboard.type(CREDENTIALS.password, { delay: 3 });
  await clickAt(0.5, 0.55);
  await page.getByRole("heading", { name: "Wait! Are you human?", exact: true }).waitFor({ timeout: 5000 });
  const box = await centreOf("#captcha-box");
  assert(Math.abs(box.x - 0.5) < 0.005 && Math.abs(box.y - 0.7) < 0.005, "captcha box centred at (0.5, 0.7)");
  eq((await page.locator("#captcha-box").textContent()).trim(), "I am not a robot", "captcha box text");
  await clickAt(0.5, 0.7);
  await page.waitForURL(/\/channels\/@me$/, { timeout: 10_000 });
  const token = JSON.parse(await page.evaluate(() => localStorage.getItem("token")));
  assert(/^fake\.[0-9a-f]{32}$/.test(token), "token stored JSON-encoded in localStorage");
  const cookies = await context.cookies(origin);
  assert(cookies.some((c) => c.name === "__dcfduid"), "__dcfduid cookie set");
  const loginCalls = control.requests({ since: loginStarted }).filter((e) => e.path === "/api/v9/auth/login");
  eq(loginCalls.map((e) => e.status), [400, 400, 200], "login attempts: wrong password, captcha-required, success");
  pass(3, "credentials typed by coordinates (wrong password shown), captcha clicked at (50%, 70%), on /channels/@me");

  // 4. ------------------------------------------------------------------- the engine-style tap: IDENTIFY + READY
  step = 4;
  const identify = await sent("IDENTIFY", (m) => m.op === 2);
  eq(identify.msg.d.token, token, "IDENTIFY carries the localStorage token");
  eq(identify.msg.d.capabilities, 30717, "IDENTIFY capabilities");
  eq(identify.msg.d.presence, { status: "unknown", since: 0, activities: [], afk: false }, "IDENTIFY presence");
  eq(identify.msg.d.client_state, { guild_versions: {} }, "IDENTIFY client_state");
  const hello = await got("HELLO", (m) => m.op === 10);
  eq(hello.msg.d.heartbeat_interval, 41250, "HELLO heartbeat_interval");
  const ready = await got("READY", (m) => m.op === 0 && m.t === "READY");
  const r = ready.msg.d;
  eq(ready.msg.s, 1, "READY is s=1");
  eq(r.user.id, ids.me, "READY user");
  eq(r.guilds.length, totals.guilds, "READY guild count");
  // 0.3.0: READY lists the open private channels that are not lazy; the lazy ones come in READY_SUPPLEMENTAL
  eq(r.private_channels.length, totals.readyPrivateChannels, "READY DM + group DM count");
  eq(r.relationships.length, totals.relationships.total, "READY relationships");
  const guildShapeOk = (g) => g.properties?.id === g.id && g.properties.name && Number.isInteger(g.member_count);
  assert(r.guilds.every(guildShapeOk), "guild properties + member_count");
  const bigReady = r.guilds.find((g) => g.id === ids.guildLarge);
  assert(bigReady.large === true && bigReady.member_count === 150000, "big server is large with 150000 members");
  assert(r.private_channels.every((c) => Array.isArray(c.recipient_ids) && c.recipient_ids.length), "recipient_ids");
  assert(r.users.some((u) => u.id === ids.userA), "READY users include DM recipients");
  eq(r.resume_gateway_url, `${origin.replace("http", "ws")}/gateway`, "resume_gateway_url");
  const supplemental = await got("READY_SUPPLEMENTAL", (m) => m.t === "READY_SUPPLEMENTAL");
  eq(supplemental.msg.d.lazy_private_channels.length, totals.lazyPrivateChannels, "READY_SUPPLEMENTAL lazy DMs");
  const meCall = await waitFor(
    () => control.requests({ since: loginStarted }).find((e) => e.path === "/api/v9/users/@me" && e.status === 200),
    "GET /users/@me from the shell"
  );
  assert(meCall.hasAuthorization && meCall.hasSuperProperties, "shell sent Authorization + X-Super-Properties");
  eq([meCall.locale, meCall.timezone], ["en-US", "Asia/Jakarta"], "shell locale / timezone headers");
  await page.waitForSelector(`[data-list-item-id="guildsnav___${ids.guildLarge}"]`, { timeout: 5000 });
  const navSelector = 'nav[aria-label="Servers"][data-list-id="guildsnav"] [data-list-item-id^="guildsnav___"]';
  const navIds = await page.$$eval(navSelector, (els) =>
    els.map((e) => e.getAttribute("data-list-item-id").replace("guildsnav___", ""))
  );
  eq(navIds.filter((id) => /^\d+$/.test(id)).sort(), r.guilds.map((g) => g.id).sort(), "one guildsnav item per guild");
  pass(4, `tap saw IDENTIFY (token), HELLO, READY (${r.guilds.length} guilds, ${r.private_channels.length} DMs)`);

  // 5. ------------------------------------------------------------------------------------------ live delivery
  step = 5;
  const mGeneral = control.message({ channelId: ids.chGeneral, content: "selfcheck: hello #general" });
  const gotGeneral = await got("#general MESSAGE_CREATE", created(mGeneral.id));
  eq(gotGeneral.msg.d.guild_id, ids.guildSmall, "MESSAGE_CREATE guild_id");
  const mDm = control.message({ channelId: ids.dmLong, content: "selfcheck: hello DM" });
  await got("DM MESSAGE_CREATE", created(mDm.id));
  const mBig1 = control.message({ channelId: ids.chLargeChat, content: "selfcheck: big server, not subscribed" });
  const announces = (m) =>
    m.d.updated_channels?.some((c) => c.id === ids.chLargeChat && c.last_message_id === mBig1.id);
  const passive = await got("PASSIVE_UPDATE_V2", (m) => m.t === "PASSIVE_UPDATE_V2" && announces(m));
  eq(passive.msg.d.guild_id, ids.guildLarge, "PASSIVE_UPDATE_V2 guild_id");
  await sleep(1500);
  assert(!tap.received.some((e) => created(mBig1.id)(e.msg)), "large guild message NOT delivered before op 37");
  const click = await clickGuildLikeEngine(page, ids.guildLarge);
  assert(click.clicked, `clickGuildInRealtimePage clicked the big server (${click.reason || "ok"})`);
  const op37 = await sent("op 37", (m) => m.op === 37 && m.d?.subscriptions?.[ids.guildLarge]);
  const sub = op37.msg.d.subscriptions[ids.guildLarge];
  eq([sub.typing, sub.threads, sub.activities, sub.member_updates], [true, true, true, false], "op 37 flags");
  eq(sub.channels, { [ids.chLargeHiring]: [[0, 99]] }, "op 37 channel range");
  await page.waitForURL(new RegExp(`/channels/${ids.guildLarge}/${ids.chLargeHiring}$`), { timeout: 5000 });
  const subscribed = () => control.state().sessionsSubscribed.some((s) => s.guildIds.includes(ids.guildLarge));
  await waitFor(subscribed, "server-side subscription");
  const mBig2 = control.message({ channelId: ids.chLargeChat, content: "selfcheck: big server, subscribed" });
  await got("big server after op 37", created(mBig2.id));
  await page.waitForSelector('div[role="log"] li[id^="chat-messages-"]', { timeout: 5000 });
  pass(5, "MESSAGE_CREATE for #general + DM; big server: PASSIVE_UPDATE_V2 only, then op 37 via the engine's click");

  // 6. ------------------------------------------------------------------------------- REST from inside the page
  step = 6;
  const expectedLong = world.messageIds(ids.chLong);
  const afterRun = await pageThrough(page, ids.chLong, "after");
  assert(!afterRun.error, `after= paging failed with ${afterRun.error}`);
  eq(afterRun.ids.length, 3000, "after= paging collected 3,000 ids");
  eq(new Set(afterRun.ids).size, 3000, "after= ids are unique");
  assert(afterRun.newestFirst, "every page is newest first");
  assert(json(afterRun.ids) === json(expectedLong), "after= ids in order, equal to the world");
  const beforeRun = await pageThrough(page, ids.chLong, "before");
  eq(beforeRun.ids.length, 3000, "before= paging collected 3,000 ids");
  assert(json(beforeRun.ids) === json([...expectedLong].reverse()), "before= ids newest -> oldest");
  const mid = expectedLong[1500];
  const around = await api(`/api/v9/channels/${ids.chLong}/messages?around=${mid}&limit=50`);
  eq(around.body.map((m) => m.id), expectedLong.slice(1475, 1525).reverse(), "around=X&limit=50: 25 older + 25 from X");
  const around1 = await api(`/api/v9/channels/${ids.chLong}/messages?around=${mid}&limit=1`);
  eq(around1.body.map((m) => m.id), [mid], "around=X&limit=1 is X");
  const tooMany = await api(`/api/v9/channels/${ids.chLong}/messages?limit=101`);
  eq([tooMany.status, tooMany.body?.code], [400, 50035], "limit=101 -> 400 50035");
  const posts = new Map();
  const searchPages = [];
  for (const archived of ["false", "true"]) {
    for (let offset = 0; ; offset += 25) {
      const query = `archived=${archived}&sort_by=last_message_time&sort_order=desc&limit=25&offset=${offset}`;
      const res = await api(`/api/v9/channels/${ids.forum}/threads/search?${query}`);
      eq(res.status, 200, "threads/search status");
      for (const t of res.body.threads) posts.set(t.id, t);
      eq(res.body.first_messages.length, res.body.threads.length, "first_messages for every post");
      searchPages.push(`${archived}:${offset}:${res.body.threads.length}${res.body.has_more ? "+" : ""}`);
      if (!res.body.has_more) break;
    }
  }
  eq(posts.size, 30, "threads/search: 30 forum posts across pages");
  eq([...posts.values()].filter((t) => t.thread_metadata.archived).length, 10, "10 archived posts");
  assert(ids.forumPosts.every((id) => posts.has(id)), "every seeded post found");
  const noAccess = await api(`/api/v9/channels/${ids.chNoAccess}/messages?limit=50`);
  eq([noAccess.status, noAccess.body], [403, { message: "Missing Access", code: 50001 }], "#no-access -> 403");
  const noAuth = await api("/api/v9/users/@me", { auth: false });
  eq([noAuth.status, noAuth.body], [401, { message: "401: Unauthorized", code: 0 }], "no Authorization -> 401");
  pass(
    6,
    `in-page REST: after=0 paging 3,000 ids in ${afterRun.pages} pages, before= paging, around=, ` +
      `threads/search ${posts.size} posts [${searchPages.join(" ")}], 403, 401`
  );

  // 7. --------------------------------------------------------------------------- kick -> RESUME -> replay -> RESUMED
  step = 7;
  const sessionId = r.session_id;
  const seqs = tap.received.filter((e) => e.socket === ready.socket && e.msg.s).map((e) => e.msg.s);
  const lastSeq = Math.max(...seqs);
  const onNew = (n) => (_m, e) => e.socket >= n;
  const socketsBefore = tap.sockets.length;
  control.kick({ code: 4000 });
  const mKick = control.message({ channelId: ids.chGeneral, content: "selfcheck: sent while disconnected" });
  eq(mKick._delivery.delivered, 1, "the disconnected session buffered the message");
  const resumeSent = await sent("RESUME", (m, e) => m.op === 6 && onNew(socketsBefore)(m, e));
  const resumeD = resumeSent.msg.d;
  eq([resumeD.token, resumeD.session_id, resumeD.seq], [token, sessionId, lastSeq], "RESUME token / session / seq");
  const resumeUrl = tap.sockets[resumeSent.socket].url;
  assert(resumeUrl.startsWith(`${r.resume_gateway_url}/?`), "reconnected to resume_gateway_url");
  const replayed = await got("replayed MESSAGE_CREATE", (m, e) => created(mKick.id)(m) && onNew(socketsBefore)(m, e));
  const resumed = await got("RESUMED", (m, e) => m.t === "RESUMED" && onNew(socketsBefore)(m, e));
  assert(replayed.msg.s === lastSeq + 1 && resumed.msg.s > replayed.msg.s, "replay (s = lastSeq + 1) before RESUMED");
  const mBig3 = control.message({ channelId: ids.chLargeChat, content: "selfcheck: big server after RESUME" });
  await got("big server after RESUME", (m, e) => created(mBig3.id)(m) && onNew(socketsBefore)(m, e));
  assert(!tap.sent.some((e) => e.msg.op === 37 && e.socket >= socketsBefore), "RESUMED kept op 37 (none re-sent)");
  const post = control.thread({ parentId: ids.forum, name: "Hiring: selfcheck", content: "[HIRING] QA tester, $500" });
  const threadCreate = await got("THREAD_CREATE", (m) => m.t === "THREAD_CREATE" && m.d.id === post.thread.id);
  const tc = threadCreate.msg.d;
  assert(tc.newly_created === true && !("first_message" in tc), "THREAD_CREATE newly_created, without first_message");
  const starter = await got("starter MESSAGE_CREATE", created(post.thread.id));
  assert(starter.msg.d.channel_id === post.thread.id && starter.msg.s > threadCreate.msg.s, "starter (id = thread id)");
  const socketsBeforeOp7 = tap.sockets.length;
  control.reconnect();
  await got("op 7", (m, e) => m.op === 7 && e.socket === socketsBeforeOp7 - 1);
  await sent("RESUME after op 7", (m, e) => m.op === 6 && onNew(socketsBeforeOp7)(m, e));
  await got("RESUMED after op 7", (m, e) => m.t === "RESUMED" && onNew(socketsBeforeOp7)(m, e));
  const socketsBeforeClick = tap.sockets.length;
  control.kick();
  await page.waitForSelector('body[data-gateway="closed"]', { timeout: 5000 });
  const offlineClick = await clickGuildLikeEngine(page, ids.guildLarge);
  assert(offlineClick.clicked, "engine click on the open big server while disconnected");
  await got("RESUMED", (m, e) => m.t === "RESUMED" && onNew(socketsBeforeClick)(m, e));
  const flushed = await sent("op 37 after RESUMED", (m, e) => m.op === 37 && onNew(socketsBeforeClick)(m, e));
  assert(flushed.msg.d.subscriptions[ids.guildLarge], "the click made while disconnected is sent once resumed");
  const socketsBeforeOp9 = tap.sockets.length;
  control.invalidateSessions();
  control.kick();
  await sent("RESUME of a dead session", (m, e) => m.op === 6 && onNew(socketsBeforeOp9)(m, e));
  const op9 = await got("op 9", (m, e) => m.op === 9 && onNew(socketsBeforeOp9)(m, e));
  eq(op9.msg.d, false, "op 9 d:false");
  await sent("IDENTIFY after op 9", (m, e) => m.op === 2 && onNew(socketsBeforeOp9)(m, e));
  const ready2 = await got("new READY", (m, e) => m.t === "READY" && onNew(socketsBeforeOp9)(m, e));
  assert(ready2.msg.d.session_id !== sessionId, "op 9 -> a new session");
  const resubscribes = (m, e) => m.op === 37 && onNew(socketsBeforeOp9)(m, e) && m.d.subscriptions[ids.guildLarge];
  await sent("re-subscribe after READY", resubscribes);
  const st7 = control.state();
  assert(st7.resumes >= 3 && st7.resumed >= 2 && st7.invalidSessions >= 1 && st7.identifies >= 2, "server counters");
  pass(
    7,
    "kick -> RESUME on resume_gateway_url -> missed message replayed -> RESUMED (subscription kept); " +
      "THREAD_CREATE; op 7; offline click -> op 37 after RESUMED; op 9 -> new READY"
  );

  // 8. ---------------------------------------------------------------------------------------------------- CDN
  step = 8;
  const readOne = async (ref) => {
    const res = await api(`/api/v9/channels/${ref.channelId}/messages?around=${ref.messageId}&limit=1`);
    eq(res.body?.[0]?.id, ref.messageId, "around=X&limit=1 returns the message");
    return res.body[0];
  };
  const imgRef = summary.variants.imagePng;
  const att1 = (await readOne(imgRef)).attachments[0];
  const info = control.attachmentInfo({ id: att1.id });
  const dl1 = await fetch(att1.url);
  const bytes1 = Buffer.from(await dl1.arrayBuffer());
  eq(
    [dl1.status, dl1.headers.get("content-type"), Number(dl1.headers.get("content-length"))],
    [200, "image/png", att1.size],
    "download status / type / length"
  );
  eq(createHash("sha256").update(bytes1).digest("hex"), info.sha256, "downloaded bytes match the world");
  eq(bytes1.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG signature");
  const tampered = att1.url.replace(/hm=([0-9a-f])/, (_m, c) => `hm=${c === "0" ? "1" : "0"}`);
  eq((await fetch(tampered)).status, 404, "tampered hm -> 404");
  control.config({ attachmentTtlSec: 2 });
  const att2 = (await readOne(imgRef)).attachments[0];
  eq((await fetch(att2.url)).status, 200, "short-lived URL works at once");
  await sleep(3000);
  eq((await fetch(att2.url)).status, 404, "expired URL -> 404");
  const att3 = (await readOne(imgRef)).attachments[0];
  assert(att3.url !== att2.url, "a re-read mints a new URL");
  const dl3 = await fetch(att3.url);
  eq([dl3.status, Buffer.from(await dl3.arrayBuffer()).length], [200, att3.size], "re-read URL downloads");
  control.config({ attachmentTtlSec: 86400 });
  const redirect = await fetch(`${origin}/attachments/redirect/${ids.chGeneral}/1/r.png`, { redirect: "manual" });
  eq([redirect.status, redirect.headers.get("location")], [302, "http://127.0.0.1:18611/"], "redirect probe");
  const liarAttachment = (await readOne(summary.variants.liar)).attachments[0];
  const abort = new AbortController();
  const liar = await fetch(liarAttachment.url, { signal: abort.signal });
  let liarBytes = 0;
  for await (const chunk of liar.body) {
    liarBytes += chunk.length;
    if (liarBytes > 4 * 1024 * 1024) break;
  }
  abort.abort();
  eq([liarAttachment.size, liar.headers.get("content-length")], [2048, null], "liar: 2048 B declared, no length");
  assert(liarBytes > 4 * 1024 * 1024, "liar streams past its declared size");
  pass(8, `CDN: signed download (${bytes1.length} B, sha256 ok), tampered 404, ttl 2 s -> 404, re-read ok, probes ok`);

  // 9. ---------------------------------------------------------------------- GUILD_DELETE, then expire -> /login
  step = 9;
  control.guildRemove({ guildId: ids.guildTiny });
  const guildDelete = await got("GUILD_DELETE", (m) => m.t === "GUILD_DELETE" && m.d.id === ids.guildTiny);
  assert(!("unavailable" in guildDelete.msg.d), "GUILD_DELETE without unavailable");
  const guildsNow = await api("/api/v9/users/@me/guilds");
  assert(!guildsNow.body.some((g) => g.id === ids.guildTiny), "removed guild gone from REST");
  const tinyItem = `[data-list-item-id="guildsnav___${ids.guildTiny}"]`;
  await page.waitForSelector(tinyItem, { state: "detached", timeout: 5000 });
  control.expire();
  await page.waitForURL(/\/login$/, { timeout: 15_000 });
  const st9 = control.state();
  assert(st9.closes.some((c) => c.code === 4004 && c.by === "server"), "server closed the socket with 4004");
  const lastClose = JSON.parse(await page.evaluate(() => sessionStorage.getItem("fake_last_close")));
  eq(lastClose.code, 4004, "page saw close code 4004");
  eq(await page.evaluate(() => localStorage.getItem("token")), null, "token removed from localStorage");
  const oldToken = await fetch(`${origin}/api/v9/users/@me`, { headers: { Authorization: token } });
  eq(oldToken.status, 401, "old token -> 401");
  eq(st9.tokenValid, false, "state.tokenValid false");
  eq(tap.errors, { parse: 0, noData: 0, inflate: 0 }, "engine-style inflate: no parse / empty-flush / inflate errors");
  eq(pageErrors, [], "no page errors");
  pass(9, `GUILD_DELETE; expire -> closed 4004, page on /login, token gone (${tap.received.length} frames, 0 errors)`);

  // 10. ---------------------------------------------------------------------------------------- clean shutdown
  step = 10;
  await context.close();
  context = null;
  await fake.close();
  fake = null;
  let leftovers = "";
  try {
    leftovers = execFileSync("pgrep", ["-af", profileDir], { encoding: "utf8" }).trim();
  } catch {
    leftovers = "";
  }
  eq(leftovers, "", "no browser process left for the profile");
  const portOpen = await new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
  assert(!portOpen, "fake port closed");
  fs.rmSync(profileDir, { recursive: true, force: true });
  profileDir = null;
  clearTimeout(watchdog);
  await sleep(200);
  const handles = process.getActiveResourcesInfo().filter((h) => !["TTYWrap", "PipeWrap", "FSReqCallback"].includes(h));
  eq(handles, [], "no open handles left in the self check process");
  pass(10, "browser closed, no leftover Chromium process, fake closed (port refused), no open handles");
  console.log(`SELF-CHECK PASSED: 10/10 steps, ${assertions} assertions, ${elapsed()}`);
}

main().catch(async (error) => {
  console.log(`FAIL ${step} ${error?.stack || error}`);
  try {
    if (context) await context.close();
  } catch {
    // ignore
  }
  try {
    if (fake) await fake.close();
  } catch {
    // ignore
  }
  if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true });
  process.exit(1);
});
