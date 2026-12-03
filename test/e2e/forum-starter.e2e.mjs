// Real Chrome and Fake Discord on a disposable database. Run with SOLO_TEST_PG and an installed Chrome.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startFakeDiscord } from "../fake-discord/index.mjs";
import { appEnv, freshDatabase, ROOT, sleep, waitFor } from "./lib.mjs";

const port = 18637;
const base = `http://127.0.0.1:${port}`;
const owner = { username: "forum-owner", password: "local-forum-test-owner-password" };
const dataDir = fs.mkdtempSync(path.join(ROOT, "runtime", "forum-starter-e2e-"));
const headers = { "X-Solo": "1", "Content-Type": "application/json", Origin: base };
let app;
let fake;

async function request(route, method = "GET", body) {
  const response = await fetch(`${base}/api${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.ok(response.ok, `${method} ${route} returned ${response.status}`);
  return response;
}

try {
  fake = await startFakeDiscord({ seed: 13, options: { captcha: false } });
  const { ids, credentials } = fake.world.summary();
  Object.assign(process.env, appEnv({
    port, dbUrl: await freshDatabase("discord_solo_forum_starter_e2e"), dataDir, fakeOrigin: fake.origin,
    extra: { STORAGE_PAUSE_FREE_BYTES: "0", STORAGE_STOP_FREE_BYTES: "0", READER_MIN_INTERVAL_MS: "0", READER_JITTER_MS: "0" },
  }));
  const { createApp } = await import("../../src/app.js");
  const { setOwner } = await import("../../src/auth/auth-service.js");
  const { readForumStarterInBrowser } = await import("../../src/engine/browser-history.js");
  let timeoutThread;
  app = await createApp({
    catchupOptions: { readForumStarter: (options) => readForumStarterInBrowser({
      ...options, timeoutMs: options.threadId === timeoutThread ? 900 : undefined,
    }) },
  });
  await setOwner(owner.username, owner.password);
  await app.listen();
  headers.Cookie = (await request("/auth/login", "POST", owner)).headers.get("set-cookie").split(";")[0];
  await request("/discord/login", "POST");
  await waitFor(() => app.session.login?.state === "waiting_user", { label: "Fake Discord login form" });
  const login = await app.session.browser.getPage("login");
  await login.fill('input[name="email"]', credentials.email);
  await login.fill('input[name="password"]', credentials.password);
  await login.click('button[type="submit"]');
  await waitFor(() => app.session.state === "connected" && app.session.tap?.clientHeaders?.["x-super-properties"], { label: "Fake Discord connected" });
  await waitFor(async () => (await (await request("/structure")).json()).channels.some((channel) => channel.id === ids.forum), { label: "forum in Solo" });

  const page = await app.session.browser.getPage("forum-starter-dashboard-test");
  const cookieOffset = headers.Cookie.indexOf("=");
  await page.context().addCookies([{ name: headers.Cookie.slice(0, cookieOffset), value: headers.Cookie.slice(cookieOffset + 1), url: base }]);
  const pushes = [];
  page.on("websocket", (socket) => socket.on("framereceived", ({ payload }) => {
    if (typeof payload === "string") pushes.push(JSON.parse(payload));
  }));
  let feedRequests = 0;
  page.on("request", (r) => { if (r.url().startsWith(`${base}/api/feed?`)) feedRequests += 1; });
  await page.goto(`${base}/#/live`);
  await page.getByTestId("feed-guild").selectOption(ids.guildSmall);
  await page.getByTestId("feed-channel").selectOption(ids.forum);
  await page.locator('section[aria-busy="false"]').waitFor();
  const item = (id) => page.locator(`[data-testid="feed-item"][data-id="${id}"]`);
  const starterRows = async (id) => (await app.q("SELECT id::text, source FROM message WHERE id=$1 AND channel_id=$1", [id])).rows;
  const historyReads = (id) => fake.control.requests().filter((r) => r.path === `/api/v9/channels/${id}/messages`);
  const directReads = (id) => historyReads(id).filter(({ query }) => query.limit === "1" && query.before === (BigInt(id) + 1n).toString());
  const tabClosed = () => !app.session.browser.pages.has("forum-starter");
  const create = (name) => fake.world.createThread({ parentId: ids.forum, name, content: `${name} opener` });
  const announce = ({ thread }) => fake.control.emit({ t: "THREAD_CREATE", d: { ...fake.world.serializeThread(thread), newly_created: true } });
  const sendStarter = ({ starter }) => fake.control.emit({ t: "MESSAGE_CREATE", d: fake.world.serializeMessage(starter, { gateway: true }) });

  const normal = fake.control.thread({ parentId: ids.forum, name: "Normal forum post", content: "Gateway opener" });
  await item(normal.starter.id).waitFor();
  assert.deepEqual(await starterRows(normal.starter.id), [{ id: normal.starter.id, source: "realtime" }]);
  assert.equal(historyReads(normal.starter.id).length, 0);
  console.log("PASS Gateway opener needs no tab or GET");

  for (const replies of [0, 65]) {
    const post = create(`Browser opener with ${replies} newer replies`);
    for (let i = 0; i < replies; i += 1) fake.world.createMessage({ channelId: post.thread.id, content: `reply ${i + 1}` });
    const feedBefore = feedRequests;
    const budgetBefore = app.session.reader.budgetUsage().monitor.hour;
    announce(post);
    await item(post.starter.id).getByText("recovered", { exact: true }).waitFor();
    assert.deepEqual(await starterRows(post.starter.id), [{ id: post.starter.id, source: "backfill" }]);
    assert.ok(tabClosed());
    assert.equal(feedRequests, feedBefore);
    assert.equal(historyReads(post.starter.id).some(({ query }) => query.before), replies > 0);
    assert.equal(directReads(post.starter.id).length, 0);
    assert.ok(app.session.reader.budgetUsage().monitor.hour > budgetBefore);
    sendStarter(post);
    await sleep(400);
    assert.equal(await item(post.starter.id).count(), 1);
    assert.equal(pushes.filter(({ type, data }) => type === "feed.message" && data.id === post.starter.id).length, 1);
  }
  console.log("PASS a temporary tab recovers initial and older history, then closes without duplicates");

  const longThread = create("Browser page limit");
  for (let i = 0; i < 210; i += 1) fake.world.createMessage({ channelId: longThread.thread.id, content: `reply ${i + 1}` });
  announce(longThread);
  await item(longThread.starter.id).getByText("recovered", { exact: true }).waitFor();
  assert.equal(directReads(longThread.starter.id).length, 1);
  assert.equal(historyReads(longThread.starter.id).length - directReads(longThread.starter.id).length, 4);
  assert.deepEqual(await starterRows(longThread.starter.id), [{ id: longThread.starter.id, source: "backfill" }]);
  assert.ok(tabClosed());
  console.log("PASS a busy thread stops browsing after four history requests before using the exact GET");

  const timedOut = create("Timed out browser");
  timeoutThread = timedOut.thread.id;
  fake.control.config({ latencyMs: 1_200 });
  announce(timedOut);
  await item(timedOut.starter.id).getByText("recovered", { exact: true }).waitFor();
  assert.equal(directReads(timedOut.starter.id).length, 1);
  assert.ok(tabClosed());
  console.log("PASS a tab timeout uses one exact direct GET");

  const racing = create("Gateway races browser");
  announce(racing);
  await waitFor(() => !tabClosed(), { label: "browser reading the opener" });
  sendStarter(racing);
  await item(racing.starter.id).waitFor();
  await waitFor(tabClosed, { label: "temporary tab closed after the Gateway reply" });
  assert.deepEqual(await starterRows(racing.starter.id), [{ id: racing.starter.id, source: "realtime" }]);
  assert.equal(directReads(racing.starter.id).length, 0);
  console.log("PASS a Gateway opener during the tab read wins and stays realtime");

  const cancelled = create("Shutdown during browser read");
  announce(cancelled);
  await waitFor(() => !tabClosed(), { label: "temporary tab open before shutdown" });
  app.catchup.stop();
  await waitFor(tabClosed, { label: "temporary tab closed on shutdown" });
  assert.deepEqual(await starterRows(cancelled.starter.id), []);
  assert.equal(directReads(cancelled.starter.id).length, 0);
  assert.equal((await app.q("SELECT state FROM catchup_gap WHERE channel_id=$1", [cancelled.thread.id])).rows[0].state, "pending");
  console.log("PASS shutdown closes the tab and leaves its job pending");
} finally {
  await app?.close();
  await fake?.close();
}
