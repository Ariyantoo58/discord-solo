// The owner's whole FIRST DAY, in a real browser, against the REAL Solo image + compose definition (headful Chrome
// 158 under Xvfb in the container) and a fake Discord + AI stub (the "fakes" container): FIXLIST-2026-11-24 B1-B6 in one
// flow. Test project only (test/docker/compose.test.yml); never a real Discord, never the office AI gateway.
//   1 open the app, owner login (3 wrong passwords first)      2 connect a FAKE Discord account through the live
//   login; Discord lands on /quest-home (B1)                    3 monitoring runs
//   4 Discord unreachable for 75 s -> "Terputus, mencoba lagi..." -> recovers by itself, a DM sent after arrives (B3)
//   5 watch #jobs with leads ticked (warning shown), #general without; the AI cap (2/hour here) is hit (B4)
//   6 the dashboard opens with the latest 50 messages selected, then an export stops on a fake 40002 and resumes (B6)
//   7 the big-export confirm (full history + all servers) is shown and can be cancelled (B6)
//   8 the app opened at a wrong address shows the help page (B5)
//   9 docker compose up --force-recreate with Chrome running -> everything still works, no new login (B2)
// Usage: E2E_HOLDS_HEAT_LOCK=1 flock /home/diaz/.cache/claude-heavy.lock nice -n 15 node test/docker/firstday.e2e.mjs
import fs from "node:fs";
import path from "node:path";
import { chromium } from "patchright";
import { selectClaudeFixture } from "../ai-stub/client.mjs";
import { makeChecker } from "../e2e/lib.mjs";
import {
  APP,
  APP_CONTAINER,
  apiClient,
  compose,
  connectDiscordInUi,
  containerLog,
  coolDown,
  docker,
  fakeControl,
  fakes,
  ROOT,
  SCREENS,
  setOwner,
  sleep,
  waitApp,
  waitFor,
} from "./lib.mjs";

const IMAGE = process.argv.includes("--image") ? process.argv[process.argv.indexOf("--image") + 1] : "discord-solo:fix-test";
const OWNER = { username: "victor", password: "firstday-owner-passphrase-1" };
const RUN = path.join(ROOT, "runtime", `firstday-${Date.now()}`);
fs.mkdirSync(RUN, { recursive: true });
fs.mkdirSync(SCREENS, { recursive: true });
const check = makeChecker();
const opts = { image: IMAGE, env: { FAKE_CAPTCHA: "on", FAKE_LOGIN_LANDING: "/quest-home", LEADS_AI_MAX_PER_HOUR: "2" } };
let browser;
let page;
let summary;
const consoleErrors = [];

const shot = (name) => page.screenshot({ path: path.join(SCREENS, `${name}.png`) }).catch(() => {});
const pill = async () => (await page.getAttribute('[data-testid="conn-pill"]', "data-state").catch(() => null)) || "";
const pillText = async () => (await page.textContent('[data-testid="conn-pill"]').catch(() => "")) || "";
const api = () => {
  const c = apiClient();
  return {
    async call(p, o) {
      if (!c._in) {
        await c.login(OWNER.username, OWNER.password);
        c._in = true;
      }
      return c.call(p, o);
    },
  };
};
const admin = api();
const feedHas = (text) => page.locator('[data-testid="feed-item"]', { hasText: text }).count();

try {
  await coolDown();
  compose(["down", "-v", "--remove-orphans"], { ...opts, allowFail: true });
  compose(["up", "-d", "--no-build"], { ...opts, heavy: true });
  await waitApp(180_000);
  setOwner(OWNER.username, OWNER.password);
  summary = await fakeControl("world-summary");
  check.pass("stack up", `${IMAGE}; fake Discord ${summary.totals.guilds} servers / ${summary.totals.messages} messages; AI stub; outage proxy`);

  browser = await chromium.launch({ headless: true, args: ["--host-resolver-rules=MAP solo-wrong.test 127.0.0.1"] });
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, acceptDownloads: true });
  page = await context.newPage();
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));

  // 1 ---------------------------------------------------------------------------------------------------------------
  await check.step("1. owner login: 3 wrong passwords are refused (no lock-out), the right one gets in", async () => {
    await page.goto(APP);
    for (let i = 1; i <= 3; i += 1) {
      await page.fill('input[name="username"]', OWNER.username);
      await page.fill('input[name="password"]', `wrong-password-${i}`);
      await page.click('button[type="submit"]');
      await page.waitForSelector('[data-testid="login-error"]');
      const text = await page.textContent('[data-testid="login-error"]');
      if (!/incorrect username or password/i.test(text)) throw new Error(`attempt ${i}: ${text}`);
    }
    await shot("01-owner-wrong-password");
    await page.fill('input[name="password"]', OWNER.password);
    await page.click('button[type="submit"]');
    await page.waitForSelector('[data-testid="btn-login"]');
    await shot("02-akun-empty");
  }, { critical: true });

  await selectClaudeFixture(page, APP);

  // 2 ---------------------------------------------------------------------------------------------------------------
  await check.step("2. B1: connect a FAKE Discord account through the live login (captcha); Discord lands on /quest-home", async () => {
    const before = await fakeControl("state");
    await connectDiscordInUi(page, { ...summary.credentials, captcha: true, shot: (n) => shot(`03-${n}`) });
    await shot("04-login-connected");
    await page.waitForSelector('[data-testid="conn-pill"][data-state="connected"]', { timeout: 90_000 });
    const after = await fakeControl("state");
    const landed = (await fakeControl("requests?since=0")).filter?.((r) => r.path === "/quest-home").length ?? "?";
    if (after.logins !== before.logins + 1) throw new Error(`logins ${before.logins} -> ${after.logins}`);
    const log = containerLog(APP_CONTAINER);
    const via = /login detected","via":"(\w+)"/.exec(log)?.[1];
    if (via !== "ready" && via !== "probe") throw new Error(`login detected via ${via}`);
    return `detected via ${via} (Quests page loads: ${landed})`;
  }, { critical: true });

  // 3 ---------------------------------------------------------------------------------------------------------------
  await check.step("3. monitoring runs: account + server count on Akun", async () => {
    await page.goto(`${APP}/#/akun`);
    await page.waitForSelector('[data-testid="account-name"]');
    await waitFor(async () => (await page.textContent('[data-testid="guild-count"]')).trim().startsWith(String(summary.totals.guilds)), { label: "guild count", timeoutMs: 30_000 });
    await shot("05-akun-connected");
  });

  // 4 ---------------------------------------------------------------------------------------------------------------
  await check.step("4. B3: Discord unreachable for 75 s -> 'Offline, retrying…' -> recovers by itself; a DM sent after arrives", async () => {
    await fakes("/proxy/down", { mode: "refuse" });
    const downAt = Date.now();
    try {
      // production timings: the 15 s safety net, then one failed reload -> "offline"
      await waitFor(async () => (await pill()) === "offline", { timeoutMs: 60_000, label: "pill says offline" });
      const label = await pillText();
      if (!label.includes("Offline, retrying")) throw new Error(`pill text "${label}"`);
      await page.waitForSelector('[data-testid="offline-notice"]');
      await shot("06-outage-offline");
      while (Date.now() - downAt < 75_000) {
        if ((await pill()) === "error") throw new Error("parked in 'Failed' during the outage");
        await sleep(1000);
      }
    } finally {
      await fakes("/proxy/up", {}); // never leave the fake world down for the later steps (POST: body given)
    }
    const offlineAfter = ((Date.now() - downAt) / 1000).toFixed(0);
    const upAt = Date.now();
    await page.waitForSelector('[data-testid="conn-pill"][data-state="connected"]', { timeout: 120_000 });
    const back = ((Date.now() - upAt) / 1000).toFixed(0);
    await shot("07-outage-recovered");
    const tag = `after-outage-${Date.now().toString(36)}`;
    await fakeControl("message", { channelId: summary.ids.dmLong, content: `Halo ${tag}` });
    await page.goto(`${APP}/#/live`);
    await waitFor(async () => (await feedHas(tag)) > 0, { timeoutMs: 30_000, label: "DM after the outage in the feed" });
    return `offline shown, recovered ${back} s after the network came back (down ${offlineAfter} s)`;
  });

  // 5 ---------------------------------------------------------------------------------------------------------------
  await check.step("5. B4: watching a channel leaves leads off; leads ticked on #jobs only (warning shown); the AI cap is hit", async () => {
    await page.goto(`${APP}/#/live`);
    await page.click('[data-testid="btn-watch"]');
    await page.waitForSelector('[data-testid="watch-picker"]');
    await page.waitForSelector('[data-testid="leads-hint"]');
    const search = '[data-testid="watch-picker"] input[aria-label="Cari server atau channel"]';
    await page.fill(search, "jobs");
    await page.check(`[data-testid="watch-${summary.ids.chJobs}"]`);
    if (await page.isChecked(`[data-testid="leads-${summary.ids.chJobs}"]`)) throw new Error("leads ticked by default");
    await page.check(`[data-testid="leads-${summary.ids.chJobs}"]`);
    await page.waitForSelector(`[data-testid="leads-warning-${summary.ids.chJobs}"]`);
    await page.fill(search, "general");
    await page.check(`[data-testid="watch-${summary.ids.chGeneral}"]`);
    await shot("08-watch-leads-optin");
    await page.click('[data-testid="watch-save"]');
    await waitFor(async () => (await admin.call("/watch")).json?.length === 2, { label: "watch saved" });
    const watch = (await admin.call("/watch")).json;
    if (watch.find((w) => w.channelId === summary.ids.chGeneral)?.leads !== false) throw new Error("#general got leads");
    const aiBefore = (await fakes("/ai/state")).calls;
    for (let i = 0; i < 3; i += 1) {
      await fakeControl("message", { channelId: summary.ids.chJobs, content: `Hiring: need a Unity developer for a mobile game #${i}, paid $${500 + i}` });
    }
    await fakeControl("message", { channelId: summary.ids.chGeneral, content: "Hiring: need a Godot dev, paid $900 (general chat: watched, no leads)" });
    await page.goto(`${APP}/#/leads`);
    await waitFor(async () => (await fakes("/ai/state")).calls - aiBefore >= 2, { timeoutMs: 60_000, label: "2 AI calls" });
    await sleep(8000); // more ticks: the cap must hold
    const calls = (await fakes("/ai/state")).calls - aiBefore;
    if (calls !== 2) throw new Error(`${calls} AI calls (cap 2/hour)`);
    await page.reload();
    await page.waitForSelector('[data-testid="ai-capped"]', { timeout: 30_000 });
    await page.waitForSelector('[data-testid="ai-quota"]');
    await shot("09-leads-cap-hit");
    await page.click('[data-testid="view-pending"]');
    // the list of the previous view stays until the pending one is loaded: wait for the pending leads themselves
    // (2026-11-27: reading the first row right after the click raced that load and read an approved lead)
    await waitFor(
      async () => {
        const states = await page.locator('[data-testid="lead"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-state")));
        return states.length >= 1 && states.every((s) => s === "queued" || s === "judging");
      },
      { label: "a lead waiting" }
    );
    const waitingText = await page.locator('[data-testid="lead"]').first().textContent();
    if (!/quota/i.test(waitingText)) throw new Error(`waiting lead says "${waitingText.slice(0, 120)}"`);
    await shot("10-leads-waiting-quota");
    const leads = (await admin.call("/leads?view=pending")).json;
    const all = [...leads.items];
    if (all.some((l) => /general chat/.test(l.body))) throw new Error("the #general post became a lead");
    return `${calls} AI calls; ${leads.counts.approved} judged, ${leads.counts.pending} waiting for quota; #general not judged`;
  });

  // 6 ---------------------------------------------------------------------------------------------------------------
  await check.step("6. B6: the first DM batches stop at once on a fake 40002; owner lifts it; resume -> done", async () => {
    await page.goto(`${APP}/#/export`);
    await page.waitForSelector('[data-testid="btn-export"]');
    if (!(await page.isChecked('[data-testid="scope-latest"]'))) throw new Error("the first batch is not selected by default");
    await page.check('[data-testid="scope-recent"]');
    if (await page.getByRole("spinbutton", { name: "Number of days" }).inputValue() !== "7") throw new Error("the recent window is not prefilled with seven days");
    await page.check('[data-testid="scope-latest"]');
    if (!(await page.isChecked('[data-testid="servers-none"]'))) throw new Error("servers selected by default");
    const hint = await page.textContent('[data-testid="export-hint"]');
    if (/safe for the account/i.test(hint) || !/may restrict the account/i.test(hint)) throw new Error(`hint: ${hint}`);
    await shot("11-export-defaults");
    await fakeControl("restrict", { mode: "40002", after: 2 });
    await page.click('[data-testid="btn-export"]');
    await page.waitForSelector('[data-testid="export-job"][data-status="failed"]', { timeout: 120_000 });
    const err = await page.textContent('[data-testid="export-error"]');
    if (!/account verification|refused account access/i.test(err)) throw new Error(`export error text: ${err}`);
    await shot("12-export-stopped-40002");
    const { hits } = await fakeControl("unrestrict");
    if (hits !== 1) throw new Error(`${hits} requests got the flag (expected the reader to stop at the first)`);
    await page.goto(`${APP}/#/akun`);
    await page.waitForSelector('[data-testid="reader-block"]');
    await shot("13-akun-reads-stopped");
    await page.click('[data-testid="btn-unblock"]');
    await page.waitForSelector('[data-testid="reader-block"]', { state: "detached", timeout: 20_000 });
    await page.goto(`${APP}/#/export`);
    await page.click('[data-testid="export-resume"]');
    await page.waitForSelector('[data-testid="export-job"][data-status="done"]', { timeout: 240_000 });
    await page.waitForSelector('[data-testid="export-download"]');
    await shot("14-export-resumed-done");
    const job = (await admin.call("/export")).json[0];
    const cursors = job.progress?.channelsTotal;
    return `stopped after the first flagged answer; resumed to done (${job.progress?.messages || 0} messages, ${cursors} DMs, zip ${job.zip_bytes} bytes)`;
  });

  // 7 ---------------------------------------------------------------------------------------------------------------
  await check.step("7. B6: full history + all servers asks for an explicit confirm with an estimate (cancelled here)", async () => {
    await page.click('[data-testid="scope-all"]');
    await page.click('[data-testid="servers-all"]');
    await page.click('[data-testid="btn-export"]');
    await page.waitForSelector('[data-testid="export-confirm"]');
    if (!(await page.isDisabled('[data-testid="export-confirm-go"]'))) throw new Error("big export startable without ticking the risk box");
    const text = await page.textContent('[data-testid="export-confirm"]');
    await shot("15-export-big-confirm");
    // Changing an option closes the box: what is confirmed is always what is shown (review 2026-11-24).
    await page.check('[data-testid="export-understood"]');
    if (!(await page.isDisabled('[data-testid="scope-recent"]'))) throw new Error("options editable under an open confirm");
    await page.click('[data-testid="export-confirm-cancel"]');
    await page.waitForSelector('[data-testid="export-confirm"]', { state: "detached" });
    await page.click('[data-testid="btn-export"]');
    await page.waitForSelector('[data-testid="export-confirm"]');
    if (await page.isChecked('[data-testid="export-understood"]')) throw new Error("the risk box stayed ticked after Batal");
    await page.click('[data-testid="export-confirm-cancel"]');
    const jobs = (await admin.call("/export")).json;
    if (jobs.length !== 1) throw new Error(`${jobs.length} jobs`);
    return text.replace(/\s+/g, " ").slice(0, 140);
  });

  // 8 ---------------------------------------------------------------------------------------------------------------
  await check.step("8. B5: opened at another address (a name for the Dell) -> the readable help page", async () => {
    const p2 = await context.newPage();
    const res = await p2.goto("http://solo-wrong.test:18750/");
    if (res.status() !== 403) throw new Error(`status ${res.status()}`);
    await p2.waitForSelector('[data-testid="access-help"]');
    await p2.screenshot({ path: path.join(SCREENS, "16-wrong-address-help.png") });
    await p2.close();
  });

  // 9 ---------------------------------------------------------------------------------------------------------------
  await check.step("9. B2: docker compose up --force-recreate with Chrome running -> reconnected, same session, data intact", async () => {
    await coolDown();
    const before = await fakeControl("state");
    const leadsBefore = (await admin.call("/leads?view=approved")).json.counts;
    const recreatedAt = Date.now();
    compose(["up", "-d", "--no-build", "--force-recreate", "app"], { ...opts, heavy: true });
    await waitApp(180_000);
    // The NEW container's own READY (the open page may still show the old "connected" until its socket is back).
    await waitFor(
      async () => {
        const st = (await admin.call("/status")).json;
        return st?.connection?.state === "connected" && (st.connection.gateway?.startedAt || 0) > recreatedAt ? st : null;
      },
      { timeoutMs: 150_000, label: "the new container connected" }
    );
    await page.goto(`${APP}/#/akun`);
    await page.waitForSelector('[data-testid="conn-pill"][data-state="connected"]', { timeout: 60_000 });
    const after = await fakeControl("state");
    if (after.logins !== before.logins) throw new Error("a new Discord login was needed");
    const name = await page.textContent('[data-testid="account-name"]');
    const leadsAfter = (await admin.call("/leads?view=approved")).json.counts;
    if (leadsAfter.approved !== leadsBefore.approved) throw new Error(`leads ${leadsBefore.approved} -> ${leadsAfter.approved}`);
    const jobs = (await admin.call("/export")).json;
    if (jobs[0]?.status !== "done") throw new Error("export history lost");
    const log = containerLog(APP_CONTAINER);
    if (/removed a stale Chrome profile lock/.test(log)) throw new Error("the old container left a stale lock (not a clean shutdown)");
    await shot("17-after-recreate");
    // The Live page stays open across a restart: it refetches when its socket comes back (no manual reload).
    await page.goto(`${APP}/#/live`);
    const tag = `after-recreate-${Date.now().toString(36)}`;
    await fakeControl("message", { channelId: summary.ids.dmLong, content: tag });
    await waitFor(async () => (await feedHas(tag)) > 0, { timeoutMs: 30_000, label: "a DM after the recreate" });
    // and a second restart while the Live page is open: the messages sent meanwhile appear once its socket is back
    const tag2 = `during-restart-${Date.now().toString(36)}`;
    compose(["restart", "app"], { ...opts, heavy: true });
    await fakeControl("message", { channelId: summary.ids.dmLong, content: tag2 });
    await waitFor(async () => (await feedHas(tag2)) > 0, { timeoutMs: 120_000, label: "a DM sent during a restart, shown without a reload" });
    await shot("18-live-after-recreate");
    return `${name}; no new login; ${leadsAfter.approved} leads + the export kept; live feed works`;
  });

  await check.step("the app never wrote to Discord (only GETs + the login form + the gateway)", async () => {
    const list = await fakeControl("requests?since=0");
    const writes = list.filter((r) => r.method !== "GET" && r.method !== "HEAD" && !String(r.path).includes("/auth/") && !String(r.path).startsWith("/_fake/"));
    if (writes.length) throw new Error(`non-GET: ${writes.map((w) => `${w.method} ${w.path}`).slice(0, 5).join(", ")}`);
    return `${list.length} requests, 0 writes`;
  });
} catch (error) {
  check.fail("harness", error?.stack || String(error));
  await shot("zz-failure").catch(() => {});
} finally {
  await browser?.close().catch(() => {});
  try {
    fs.writeFileSync(path.join(RUN, "app.log"), containerLog(APP_CONTAINER));
  } catch {
    // ignore
  }
  if (!process.argv.includes("--keep")) compose(["down", "-v", "--remove-orphans"], { ...opts, allowFail: true });
  if (consoleErrors.length) console.log(`  (UI console errors: ${consoleErrors.slice(0, 6).join(" | ")})`);
  const failed = check.results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(RUN, "results.json"), JSON.stringify(check.results, null, 2));
  console.log(`\n${check.results.length - failed.length}/${check.results.length} passed; artifacts in ${RUN}; screenshots in ${SCREENS}`);
  process.exitCode = failed.length ? 1 : 0;
}
