// Run against Fake Discord and a dedicated Postgres database. BROWSER_EXECUTABLE_PATH can point to a local Chrome.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import yauzl from "yauzl";
import { startFakeDiscord } from "../fake-discord/index.mjs";
import { appEnv, freshDatabase, ROOT, sleep, waitFor } from "./lib.mjs";

const OWNER = { username: "export-owner", password: "local-export-test-owner-password" };
const root = fs.mkdtempSync(path.join(ROOT, "runtime", "export-history-e2e-"));
const port = 18636;
const base = `http://127.0.0.1:${port}`;
const conversationDelay = { min: 200, max: 600 };
const headers = { "X-Solo": "1", "Content-Type": "application/json", Origin: base };
let fake;
let app;

async function request(route, method = "GET", body) {
  const response = await fetch(`${base}/api${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) throw new Error(`${method} ${route} -> ${response.status} ${await response.text()}`);
  return response;
}

async function json(route, method, body) {
  return (await request(route, method, body)).json();
}

async function readZip(buffer, filename) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (openError, zip) => {
      if (openError) return reject(openError);
      zip.on("error", reject);
      zip.on("end", () => reject(new Error(`${filename} missing from ZIP`)));
      zip.on("entry", (entry) => {
        const separator = entry.fileName.indexOf("/");
        if (separator < 1 || entry.fileName.slice(separator + 1) !== filename) return zip.readEntry();
        zip.openReadStream(entry, async (streamError, stream) => {
          if (streamError) return reject(streamError);
          try {
            const chunks = [];
            for await (const chunk of stream) chunks.push(chunk);
            resolve(Buffer.concat(chunks).toString("utf8"));
          } catch (error) {
            reject(error);
          } finally {
            zip.close();
          }
        });
      });
      zip.readEntry();
    });
  });
}

try {
  fake = await startFakeDiscord({ seed: 13, options: { captcha: false } });
  const summary = fake.world.summary();
  const dbUrl = await freshDatabase("discord_solo_browser_export");
  Object.assign(process.env, appEnv({
    port, dbUrl, dataDir: root, fakeOrigin: fake.origin,
    extra: {
      READER_MIN_INTERVAL_MS: "0", READER_JITTER_MS: "0", AUTO_START_REALTIME: "true", STORAGE_PAUSE_FREE_BYTES: "0",
      EXPORT_CONVERSATION_DELAY_MIN_MS: String(conversationDelay.min), EXPORT_CONVERSATION_DELAY_MAX_MS: String(conversationDelay.max),
    },
  }));
  const { createApp } = await import("../../src/app.js");
  const { setOwner } = await import("../../src/auth/auth-service.js");
  app = await createApp();
  await setOwner(OWNER.username, OWNER.password);
  await app.listen();
  headers.Cookie = (await request("/auth/login", "POST", OWNER)).headers.get("set-cookie").split(";")[0];
  await json("/discord/login", "POST");
  await waitFor(() => app.session.login?.state === "waiting_user", { everyMs: 25, label: "Discord login form" });
  const loginPage = await app.session.browser.getPage("login");
  await loginPage.fill('input[name="email"]', summary.credentials.email);
  await loginPage.fill('input[name="password"]', summary.credentials.password);
  await loginPage.click('button[type="submit"]');
  await waitFor(() => app.session.state === "connected", { label: "Fake Discord connected" });
  await waitFor(async () => {
    const { rows: [row] } = await app.q("SELECT count(*)::int AS count FROM channel WHERE id = ANY($1::bigint[])", [summary.dmPanel]);
    return row.count === summary.dmPanel.length;
  }, { label: "Direct Messages stored after READY" });

  const listMessages = fake.world.listMessages;
  const latestDm = summary.ids.dmLong;
  const expectedLatestDm = listMessages.call(fake.world, fake.world.channels.get(latestDm), { limit: 50 });
  fake.world.listMessages = function (channel, query = {}) {
    if (channel.id === latestDm && !query.before && !query.after && !query.around) {
      return listMessages.call(this, channel, { ...query, limit: 10 });
    }
    if (channel.id === latestDm && String(query.before) === expectedLatestDm[9].id) {
      return [expectedLatestDm[9], ...listMessages.call(this, channel, { ...query, limit: Number(query.limit) - 1 })];
    }
    return listMessages.call(this, channel, query);
  };

  const firstBatchRequestIndex = fake.control.requests().length;
  const firstBatches = await json("/export", "POST", { includeMedia: false });
  assert.equal(firstBatches.options.scope, "latest");
  const firstBatchJob = await waitFor(async () => {
    const job = await json(`/export/${firstBatches.id}`);
    return ["done", "failed"].includes(job.status) ? job : null;
  }, { label: "default first-batch export" });
  fake.world.listMessages = listMessages;
  assert.equal(firstBatchJob.status, "done", JSON.stringify(firstBatchJob.progress));
  const firstBatchArchive = Buffer.from(await (await request(`/export/${firstBatches.id}/download`)).arrayBuffer());
  const firstBatchIds = (await readZip(firstBatchArchive, `json/messages/${latestDm}.jsonl`)).trim().split("\n").map((line) => JSON.parse(line).id);
  assert.deepEqual(firstBatchIds, expectedLatestDm.map(({ id }) => id).reverse());
  const shortDm = summary.dmPanel.map((id) => ({ id, messages: fake.world.listMessages(fake.world.channels.get(id), { limit: 50 }) }))
    .find(({ messages }) => messages.length > 0 && messages.length < 50);
  assert.ok(shortDm);
  const shortDmIds = (await readZip(firstBatchArchive, `json/messages/${shortDm.id}.jsonl`)).trim().split("\n").map((line) => JSON.parse(line).id);
  assert.deepEqual(shortDmIds, shortDm.messages.map(({ id }) => id).reverse());
  const firstBatchRequests = fake.control.requests().slice(firstBatchRequestIndex).filter((row) => row.kind === "api" && row.path.endsWith("/messages"));
  const latestReads = firstBatchRequests.filter(({ path }) => path.endsWith(`/${latestDm}/messages`));
  assert.deepEqual(latestReads.map(({ query }) => [query.limit, query.before]),
    [["50", undefined], ["40", expectedLatestDm[9].id], ["1", expectedLatestDm[48].id]]);
  assert.ok(firstBatchRequests.every(({ query }) => !query.after));
  const dmReads = firstBatchRequests.filter(({ path, query }) => !query.before && summary.dmPanel.includes(path.split("/").at(-2)));
  assert.ok(dmReads.length >= 3);
  const roomGaps = dmReads.slice(1).map(({ ts }, index) => ts - dmReads[index].ts);
  assert.ok(roomGaps.every((gap) => gap >= conversationDelay.min), `DM gaps: ${roomGaps.join(", ")} ms`);
  assert.ok(new Set(roomGaps).size > 1);
  console.log("PASS default export completes the newest 50 after a 10-message browser response and waits between DMs");

  const otherGuildChannel = summary.channels.find((channel) => channel.guildId && channel.guildId !== summary.ids.guildSmall &&
    channel.kind === "guild" && channel.type === 0 && channel.accessible && channel.messageCount);
  assert.ok(otherGuildChannel, "fixture must have a channel in another server");

  async function assertConversation({ channelId, channelName, guildId = null, guildName, categoryId, forumParentId, isThread, checkpoint, navigates }) {
    const requestIndex = fake.control.requests().length;
    const expected = fake.world.listMessages(fake.world.channels.get(channelId), { limit: 65 }).map(({ id }) => id);
    const collected = new Set();
    const floor = BigInt(expected.at(-1)) - 1n;
    const result = await app.exporter.history.collect({
      channelId, channelName, guildId, guildName, categoryId, forumParentId, isThread, checkpoint, floor,
      onBatch(batch) {
        for (const { id } of batch) if (BigInt(id) > floor) collected.add(id);
      },
    });
    assert.equal(result, "done");
    assert.deepEqual([...collected].sort(), expected.sort());
    const route = `/channels/${guildId || "@me"}/${channelId}`;
    const documents = fake.control.requests().slice(requestIndex).filter(({ kind, path }) => kind === "page" && (path === route || path.startsWith(`${route}/`)));
    assert.equal(documents.length, navigates ? 1 : 0, `Unexpected document navigations to ${route}`);
  }

  async function assertThreadServerEntry(thread) {
    const requestIndex = fake.control.requests().length;
    const serverRoute = `/channels/${thread.guildId}`;
    await assertConversation({ ...thread, navigates: false });
    const requests = fake.control.requests().slice(requestIndex);
    assert.equal(requests.filter(({ kind, path }) => kind === "page" && path === serverRoute).length, 1);
    const serverLoad = requests.findIndex(({ kind, path }) => kind === "page" && path === serverRoute);
    const threadRead = requests.findIndex(({ kind, path }) => kind === "api" && path.endsWith(`/${thread.channelId}/messages`));
    assert.ok(threadRead > serverLoad, "The server must open before GET reads the thread");
    const page = await app.session.browser.getPage("export-history");
    assert.equal(new URL(page.url()).pathname.split("/")[2], thread.guildId);
    assert.ok(await page.locator('[data-list-id="channels"]').isVisible());
    return page;
  }

  const guildId = summary.ids.guildSmall;
  const archivedThread = { guildId, channelId: summary.ids.threadDevArchived, isThread: true };
  const exportPage = await assertThreadServerEntry(archivedThread);
  await assertConversation({ guildId, channelId: summary.ids.chLong, navigates: false });
  const categoryId = "123456789";
  await exportPage.evaluate(({ guildId, channelId, categoryId }) => {
    const list = document.querySelector('[data-list-id="channels"]');
    const row = list.querySelector(`a[href="/channels/${guildId}/${channelId}"]`).closest("li");
    // Match the live server layout, where the scrollable div is #channels and the list has no data-list-id.
    const scroller = document.createElement("div");
    scroller.id = "channels";
    scroller.style.maxHeight = "220px";
    scroller.style.overflowY = "auto";
    list.before(scroller);
    scroller.append(list);
    list.removeAttribute("data-list-id");
    window.exportTestSidebarSearchScrolls = 0;
    const scrollTo = scroller.scrollTo.bind(scroller);
    scroller.scrollTo = (...args) => {
      window.exportTestSidebarSearchScrolls += 1;
      scrollTo(...args);
    };
    const spacer = document.createElement("li");
    spacer.style.height = "1200px";
    list.append(spacer);
    row.remove();
    const category = document.createElement("button");
    category.setAttribute("aria-expanded", "false");
    category.setAttribute("data-list-item-id", `channels___${categoryId}`);
    category.textContent = "Collapsed category";
    category.onclick = () => {
      category.setAttribute("aria-expanded", "true");
      category.after(row);
    };
    spacer.after(category);
    const fetchNow = window.fetch;
    window.fetch = async (input, options) => {
      const url = new URL(typeof input === "string" ? input : input.url, location.origin);
      if (url.pathname.endsWith(`/channels/${channelId}/messages`) && !url.searchParams.has("before")) {
        window.fetch = fetchNow;
        window.exportTestDelayedGuildRequest = true;
        await new Promise((resolve) => setTimeout(resolve, 2_400));
      }
      return fetchNow(input, options);
    };
  }, { guildId, channelId: summary.ids.chGeneral, categoryId }, false);
  await assertConversation({ guildId, channelId: summary.ids.chGeneral, categoryId, navigates: false });
  assert.equal(await exportPage.evaluate(() => window.exportTestDelayedGuildRequest, undefined, false), true);
  console.log("PASS a server channel inside an offscreen category opens by click and waits for a delayed request");

  const checkpoint = fake.world.listMessages(fake.world.channels.get(summary.ids.chLong), { limit: 12 }).at(-1).id;
  await assertConversation({ guildId, channelId: summary.ids.chLong, checkpoint, navigates: false });
  console.log("PASS opening a server channel with a checkpoint keeps the loaded document");

  const requestIndex = fake.control.requests().length;
  let stopBatches = 0;
  const stoppedAtLimit = await app.exporter.history.collect({
    guildId, channelId: summary.ids.chLong, floor: "0", scrollAttempts: 1,
    onBatch() { stopBatches += 1; return false; },
  });
  assert.equal(stoppedAtLimit, "done");
  assert.equal(stopBatches, 1);
  assert.ok(fake.control.requests().slice(requestIndex).filter(({ path }) => path.endsWith(`/${summary.ids.chLong}/messages`))
    .every(({ query }) => !query.before));
  console.log("PASS the history collector stops paging as soon as the export reaches its limit");

  const cachedRoute = `/channels/${guildId}/${summary.ids.chGeneral}`;
  await exportPage.evaluate((path) => {
    document.addEventListener("click", function cachedClick(event) {
      if (event.target.closest("a")?.getAttribute("href") !== path) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      window.history.pushState(null, "", path);
      document.removeEventListener("click", cachedClick, true);
    }, true);
  }, cachedRoute);
  const beforeCachedGuild = fake.control.requests().length;
  app.exporter.history.timeoutMs = 1_800;
  await assert.rejects(app.exporter.history.collect({ channelId: summary.ids.chGeneral, guildId, floor: "0", onBatch() {} }), { code: "history_timeout" });
  app.exporter.history.timeoutMs = 30_000;
  await assertConversation({ guildId, channelId: summary.ids.chGeneral, navigates: false });
  assert.ok(fake.control.requests().slice(beforeCachedGuild).every(({ kind, path }) => kind !== "page" || path !== cachedRoute));
  console.log("PASS a server channel served from cache is retried using sidebar clicks");

  const pickerChannel = { channelId: summary.ids.chLong, channelName: "long-history", guildId, guildName: "Studio Kecil" };
  await exportPage.evaluate(({ channelId, channelName, guildId, guildName }) => {
    const path = `/channels/${guildId}/${channelId}`;
    document.querySelector(`#sidebar-list a[href="${path}"]`).closest("li").remove();
    document.addEventListener("keydown", function showQuickSwitcher(event) {
      if (!event.ctrlKey || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      document.removeEventListener("keydown", showQuickSwitcher);
      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      const input = document.createElement("input");
      input.setAttribute("aria-controls", "quick-switcher-fixture");
      dialog.append(input);
      input.addEventListener("input", () => {
        if (input.value !== `#${channelName}`) return;
        for (const [index, name] of [guildName, "Another server"].entries()) {
          const option = document.createElement("a");
          option.id = `quick-switcher-fixture-item-${index}`;
          option.setAttribute("role", "option");
          option.href = index === 0 ? path : `/channels/99/${channelId}`;
          const label = document.createElement("span");
          label.textContent = channelName;
          const location = document.createElement("span");
          location.textContent = name;
          option.append(label, location);
          option.addEventListener("click", () => dialog.remove());
          dialog.append(option);
        }
      }, { once: true });
      document.body.prepend(dialog);
      input.focus();
    });
  }, pickerChannel);
  await assertConversation({ ...pickerChannel, navigates: false });
  console.log("PASS a missing sidebar channel opens from the native switcher without a document load");

  const waitForRender = exportPage.waitForFunction;
  exportPage.waitForFunction = () => assert.fail("Forum history should finish when it reads the post that started the thread");
  try {
    const channelId = summary.ids.forumPostsActive[0];
    await assertConversation({ guildId, channelId, forumParentId: summary.ids.forum, navigates: false });
    assert.equal(new URL(exportPage.url()).pathname, `/channels/${guildId}/${channelId}`);
  } finally {
    exportPage.waitForFunction = waitForRender;
  }
  console.log("PASS a forum post finishes when its starter is captured, without waiting for older history");
  const archivedPost = { guildId, channelId: summary.ids.forumPostsArchived[0], forumParentId: summary.ids.forum };
  await assertConversation({ ...archivedPost, navigates: false });
  const locationInGuild = exportPage.url();
  await assertConversation({ ...archivedThread, navigates: false });
  assert.equal(exportPage.url(), locationInGuild);
  assert.equal(await exportPage.evaluate(() => window.exportTestSidebarSearchScrolls, undefined, false), 0);
  console.log("PASS server channel search and hidden threads do not sweep the channel sidebar");
  await assertConversation({ guildId: otherGuildChannel.guildId, channelId: otherGuildChannel.id, navigates: true });
  await assertThreadServerEntry(archivedThread);
  console.log("PASS GET opens the target server from an empty tab or another server and reuses the loaded view");
  for (let reply = 0; reply < 112; reply += 1) {
    fake.world.createMessage({ channelId: archivedPost.channelId, content: `Fixture reply ${reply + 1}` });
  }
  const archivedPostFixture = fake.world.channels.get(archivedPost.channelId);
  archivedPostFixture.threadMeta.archived = true;
  const forumRequestIndex = fake.control.requests().length;
  const forumMessages = fake.world.listMessages(archivedPostFixture, { limit: 200 }).map(({ id }) => id);
  let checkpointForPost;
  const latestPost = [];
  assert.equal(await app.exporter.history.collect({
    ...archivedPost, floor: "0", messageLimit: 50,
    onBatch(batch, oldest) {
      latestPost.push(...batch.map(({ id }) => id));
      checkpointForPost = oldest;
    },
  }), "done");
  assert.deepEqual(latestPost, forumMessages.slice(0, 50));
  const locationAfterFirstBatch = exportPage.url();
  const remainingPost = [];
  assert.equal(await app.exporter.history.collect({
    ...archivedPost, floor: "0", checkpoint: checkpointForPost,
    onBatch(batch) { remainingPost.push(...batch.map(({ id }) => id)); },
  }), "done");
  assert.deepEqual(remainingPost, forumMessages.slice(50));
  assert.equal(exportPage.url(), locationAfterFirstBatch);
  const forumRequests = fake.control.requests().slice(forumRequestIndex);
  assert.ok(forumRequests.every(({ kind }) => kind !== "page"));
  const forumReads = forumRequests.filter(({ path }) => path.endsWith(`/${archivedPost.channelId}/messages`));
  assert.deepEqual(forumReads.map(({ query }) => query.before), [undefined, forumMessages[49], forumMessages[99]]);
  assert.ok(forumReads.every(({ query, method }) => query.limit === "50" && method === "GET"));
  console.log("PASS forum fallback reads one batch or resumes from its saved cursor without loading a document");
  await exportPage.addInitScript(({ delayedDm, groupDm }) => {
    const readJson = Response.prototype.json;
    Response.prototype.json = async function () {
      const data = await readJson.call(this);
      const url = new URL(this.url, location.origin);
      if (url.pathname.endsWith(`/channels/${delayedDm}/messages`) && !url.searchParams.has("before")) {
        // Chrome receives the response first, then the chat UI paints and scrolls to the latest messages.
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return data;
    };
    document.addEventListener("DOMContentLoaded", () => {
      new MutationObserver(() => {
        if (location.pathname !== `/channels/@me/${groupDm}`) return;
        for (const intro of document.querySelectorAll("#messages > li:not(.message) > div")) {
          if (intro.textContent.startsWith("This is the beginning")) intro.parentElement.remove();
        }
      }).observe(document.body, { childList: true, subtree: true });
    }, { once: true });
  }, { delayedDm: summary.ids.dmLong, groupDm: summary.ids.groupDm });
  const beforeDirectMessages = fake.control.requests().length;
  await assertConversation({ channelId: summary.ids.dmLong, navigates: false });
  await assertConversation({ channelId: summary.ids.groupDm, navigates: false });

  // Simulate opening a cached chat, where the UI changes route without emitting a history request.
  await exportPage.evaluate((route) => {
    document.addEventListener("click", function cachedClick(event) {
      if (event.target.closest("a")?.getAttribute("href") !== route) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      window.history.pushState(null, "", route);
      document.removeEventListener("click", cachedClick, true);
    }, true);
  }, `/channels/@me/${summary.ids.dmLong}`);
  app.exporter.history.timeoutMs = 1800;
  await assert.rejects(app.exporter.history.collect({ channelId: summary.ids.dmLong, floor: "0", onBatch() {} }), { code: "history_timeout" });
  app.exporter.history.timeoutMs = 30_000;
  await assertConversation({ channelId: summary.ids.dmLong, navigates: false });
  const dmDocuments = fake.control.requests().slice(beforeDirectMessages).filter(({ kind, path }) => kind === "page" && path.startsWith("/channels/@me"));
  assert.deepEqual(dmDocuments.map(({ path }) => path), ["/channels/@me"]);
  console.log("PASS DM clicks and delayed rendering keep one document load, including cached-chat retries");

  const reader = app.session.reader;
  const normalPacing = reader.pacing;
  const longPauseMs = 2_600;
  reader.pacing = { ...normalPacing, pauseEvery: 1, pauseMinMs: longPauseMs, pauseMaxMs: longPauseMs };
  app.exporter.history.timeoutMs = 1_300;
  try {
    const beforePause = fake.control.requests().length;
    await assertConversation({ channelId: summary.ids.dmLong, navigates: false });
    const paced = fake.control.requests().slice(beforePause).filter(({ path }) => path.endsWith(`/${summary.ids.dmLong}/messages`));
    assert.ok(paced.length >= 2);
    assert.ok(paced.at(-1).ts - paced[0].ts >= longPauseMs - 5);
  } finally {
    reader.pacing = normalPacing;
    app.exporter.history.timeoutMs = 30_000;
  }
  console.log("PASS browser history resumes after a reader pause longer than its history timeout");

  await exportPage.evaluate((path) => {
    const list = document.querySelector('[data-list-id^="private-channels"]');
    const row = list.querySelector(`a[href="${path}"]`).closest("li");
    const spacer = document.createElement("li");
    spacer.style.height = "1200px";
    list.append(spacer);
    list.style.maxHeight = "220px";
    list.scrollTop = 0;
    row.remove();
    list.addEventListener("scroll", () => {
      if (list.scrollTop >= 440 && !row.isConnected) spacer.before(row);
    });
  }, `/channels/@me/${summary.ids.groupDm}`);
  await assertConversation({ channelId: summary.ids.groupDm, navigates: false });
  console.log("PASS an offscreen DM is found by scrolling the sidebar and opened by click");

  await exportPage.evaluate((path) => {
    document.querySelector(`[data-list-id^="private-channels"] a[href="${path}"]`).closest("li").remove();
  }, `/channels/@me/${summary.ids.dmLong}`);
  await assertConversation({ channelId: summary.ids.dmLong, navigates: true });
  console.log("PASS a DM missing from the sidebar opens directly and collects native history");
  await app.exporter.history.close();

  const dm = summary.ids.dmLong;
  const messages = fake.world.listMessages(fake.world.channels.get(dm), { limit: 200 });
  const asDate = (id) => new Date(Number(BigInt(id) >> 22n) + 1_420_070_400_000).toISOString();
  const from = asDate(messages[179].id);
  const to = asDate(messages[110].id);
  const originalCollect = app.exporter.history.collect.bind(app.exporter.history);
  let batches = 0;
  app.exporter.history.collect = (args) => originalCollect({ ...args, async onBatch(batch, oldest) {
    await args.onBatch(batch, oldest);
    if (args.channelId === dm && ++batches === 2) await json(`/export/${app.exporter.current.id}/cancel`, "POST");
  } });
  const rangeRequestIndex = fake.control.requests().length;
  const started = await json("/export", "POST", { scope: "range", from, to, includeMedia: false, confirm: true });
  await waitFor(async () => (await json(`/export/${started.id}`)).status === "cancelled", { label: "cancel after two DM batches" });
  const { rows: [cursor] } = await app.q("SELECT oldest_seen_id::text AS id FROM export_cursor WHERE job_id = $1 AND channel_id = $2", [started.id, dm]);
  assert.ok(cursor.id);
  assert.equal((await fetch(`${base}/api/export/${started.id}/download`, { headers })).status, 404);
  fake.control.delete({ channelId: dm, messageId: cursor.id });

  await app.close();
  app = await createApp();
  await app.listen();
  await waitFor(() => app.session.state === "connected", { label: "reconnected after restart" });
  assert.equal((await json(`/export/${started.id}/resume`, "POST")).ok, true);
  const finished = await waitFor(async () => {
    const job = await json(`/export/${started.id}`);
    return ["done", "failed"].includes(job.status) ? job : null;
  }, { timeoutMs: 120_000, label: "resumed export" });
  assert.equal(finished.status, "done", JSON.stringify(finished.progress));
  const zip = Buffer.from(await (await request(`/export/${started.id}/download`)).arrayBuffer());
  const lines = (await readZip(zip, `json/messages/${dm}.jsonl`)).trim().split("\n").map((line) => JSON.parse(line).id);
  const expected = messages.filter(({ id }) => asDate(id) >= from && asDate(id) <= to).reverse().map(({ id }) => id);
  assert.deepEqual(lines, expected);
  assert.match(await readZip(zip, "index.html"), /<html/i);
  const reads = fake.control.requests().slice(rangeRequestIndex).filter((record) => record.path.endsWith(`/channels/${dm}/messages`));
  assert.ok(reads.some(({ query }) => query.before));
  assert.ok(reads.every(({ query }) => !query.after && !query.around && query.limit === "50"));
  console.log(`PASS Discord Web channel and thread navigation, DM scroll, deleted checkpoint, restart, and ZIP (${lines.length} messages)`);

  const realtime = await app.session.browser.getPage("realtime");
  await app.session.browser.context.addInitScript(({ channelId }) => {
    document.addEventListener("scroll", (event) => {
      if (location.pathname.startsWith(`/channels/@me/${channelId}`) && localStorage.getItem("export-test-stall")) {
        event.stopImmediatePropagation();
      }
    }, true);
  }, { channelId: dm });
  await realtime.evaluate(() => localStorage.setItem("export-test-stall", "1"));
  app.exporter.history.timeoutMs = 2500;
  const stalled = await json("/export", "POST", { scope: "range", from, to, includeMedia: false, confirm: true });
  const partial = await waitFor(async () => {
    const job = await json(`/export/${stalled.id}`);
    return job.status === "done" ? job : null;
  }, { label: "history with stalled scrolling" });
  assert.equal(partial.error, null);
  assert.equal(partial.progress.counts.partialChannels, 1);
  const firstDownload = await request(`/export/${stalled.id}/download`);
  assert.match(firstDownload.headers.get("content-disposition"), /-parsial\.zip/);
  const firstArchive = JSON.parse(await readZip(Buffer.from(await firstDownload.arrayBuffer()), "json/export.json"));
  assert.equal(firstArchive.partial, true);
  assert.equal(firstArchive.counts.partialChannels, 1);
  await realtime.evaluate(() => localStorage.removeItem("export-test-stall"));
  assert.equal((await json(`/export/${stalled.id}/resume`, "POST")).ok, true);
  assert.ok((await request(`/export/${stalled.id}/download`)).ok, "the previous ZIP stays available during resume");
  await waitFor(async () => {
    const job = await json(`/export/${stalled.id}`);
    return job.status === "done" && job.progress.counts?.partialChannels === 0;
  }, { label: "stalled history fixed on resume" });
  const finalDownload = Buffer.from(await (await request(`/export/${stalled.id}/download`)).arrayBuffer());
  const finalArchive = JSON.parse(await readZip(finalDownload, "json/export.json"));
  assert.equal(finalArchive.partial, false);
  console.log("PASS stalled history produces a partial ZIP, and resume keeps it available until replacement");

  const { mediaAbsPath, mediaUrlKey, queueMedia } = await import("../../src/media/media.js");
  const { snowflakeFromTime, upsertMessages } = await import("../../src/store/discord-store.js");
  const mediaId = randomUUID();
  const held = new Map();
  const hits = new Map();
  const initialCdnHandler = fake.world.cdn.handle;
  let recovering = false;
  const send = (res, name, status = 200) => {
    res.writeHead(status, { "content-type": "text/plain" });
    res.end(`qa fixture ${name}`);
  };
  fake.world.cdn.handle = (req, res, url) => {
    if (!url.pathname.startsWith("/external/export-media-qa/")) return initialCdnHandler(req, res, url);
    const name = path.basename(url.pathname, ".txt");
    hits.set(name, (hits.get(name) || 0) + 1);
    if (name === "slow" || (name === "recover-a" && recovering)) held.set(name, res);
    else if (name === "fast" || (name === "recover-b" && recovering)) send(res, name);
    else send(res, name, name === "permanent" ? 404 : 503);
    return true;
  };
  const names = ["slow", "fast", "recover-a", "recover-b", "persistent", "cached", "permanent", "oversize", "blocked"];
  const attachments = names.map((name, index) => ({ id: String(600000000 + index), filename: `${name}.txt`,
    size: name === "oversize" ? 10_000_000 : 32,
    url: `${name === "blocked" ? "https://example.invalid" : fake.origin}/external/export-media-qa/${name}.txt` }));
  const [message] = expectedLatestDm;
  const fixture = { ...fake.world.serializeMessage(message), id: snowflakeFromTime(Date.now()), attachments };
  await upsertMessages([fixture], "realtime");
  await queueMedia(attachments.map((a) => ({ ...a, kind: "attachment", declared_size: a.size })));
  await app.q("INSERT INTO export_job (id,status,phase,options) VALUES ($1,'queued','media',$2)",
    [mediaId, { scope: "latest", includeMedia: true }]);
  await app.q(`INSERT INTO export_cursor (job_id,channel_id,ord,state,fetched,message_ids)
    VALUES ($1,$2,1,'done',1,$3)`, [mediaId, latestDm, [fixture.id]]);
  const dashboard = await app.session.browser.getPage("media-qa-dashboard");
  const cookieSeparator = headers.Cookie.indexOf("=");
  await dashboard.context().addCookies([{ name: headers.Cookie.slice(0, cookieSeparator), value: headers.Cookie.slice(cookieSeparator + 1), url: base }]);
  await dashboard.goto(`${base}/#/export`);
  const card = dashboard.locator(`[data-testid="export-job"][data-id="${mediaId}"]`);
  app.exporter.kick();
  await waitFor(() => held.has("slow") && hits.has("fast"), { label: "slow and fast CDN responses" });
  const slowStarted = Date.now();
  await card.getByTestId("export-media-counts").filter({ hasText: /Media [1-9][\d,]* complete, [1-9][\d,]* remaining/ }).waitFor({ timeout: 5000 });
  const lag = Date.now() - slowStarted;
  await dashboard.reload();
  await card.getByTestId("export-media-counts").filter({ hasText: /[1-9][\d,]* remaining/ }).waitFor({ timeout: 5000 });
  await sleep(Math.max(0, 10_250 - (Date.now() - slowStarted)));
  send(held.get("slow"), "slow");
  const prior = await waitFor(async () => {
    const job = await json(`/export/${mediaId}`);
    return job.status === "done" && job;
  }, { label: "media fixture ZIP" });
  assert.ok(prior.canRetryMedia);
  assert.equal(prior.progress.media.pending, 0);
  assert.ok(prior.progress.timings.media.durationMs >= 10_000);
  assert.ok(prior.progress.timings.build.finishedAt);
  const download = async () => Buffer.from(await (await request(`/export/${mediaId}/download`)).arrayBuffer());
  const oldZip = await download();
  assert.equal(createHash("sha256").update(oldZip).digest("hex"), prior.zip_sha256);

  const cachedBytes = Buffer.from("qa cache recovered outside of the export");
  const cacheHash = createHash("sha256").update(cachedBytes).digest("hex");
  const cacheFile = mediaAbsPath(cacheHash, "txt");
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, cachedBytes);
  await app.q("UPDATE media SET status='done', sha256=$1, ext='txt', error=NULL WHERE url_key=$2",
    [cacheHash, mediaUrlKey(attachments.find((a) => a.filename === "cached.txt").url)]);
  const postResume = (mode) => fetch(`${base}/api/export/${mediaId}/resume`, { method: "POST", headers, body: JSON.stringify({ mode }) });
  assert.equal((await postResume("bogus")).status, 400);
  recovering = true;
  const retryStart = fake.control.requests().length;
  await card.getByTestId("export-retry-media").click();
  await waitFor(() => held.has("recover-a"), { label: "media-only retry" });
  assert.equal((await postResume("media")).status, 409);
  assert.deepEqual(await download(), oldZip);
  send(held.get("recover-a"), "recover-a");
  const improved = await waitFor(async () => {
    const job = await json(`/export/${mediaId}`);
    return job.status === "done" && job.zip_sha256 !== prior.zip_sha256 && job;
  }, { label: "improved ZIP" });
  const improvedZip = await download();
  assert.equal(createHash("sha256").update(improvedZip).digest("hex"), improved.zip_sha256);
  assert.equal(improved.progress.counts.mediaSkipped, prior.progress.counts.mediaSkipped - 3);
  const previousMessage = JSON.parse(await readZip(oldZip, `json/messages/${latestDm}.jsonl`));
  const recoveredMessage = JSON.parse(await readZip(improvedZip, `json/messages/${latestDm}.jsonl`));
  assert.equal(recoveredMessage.id, previousMessage.id);
  assert.equal(Object.keys(recoveredMessage._media).length, Object.keys(previousMessage._media).length + 3);
  assert.equal(hits.get("cached"), 1);
  assert.equal(hits.get("permanent"), 1);
  assert.equal(hits.get("oversize") || 0, 0);
  assert.equal(hits.get("blocked") || 0, 0);
  assert.equal(hits.get("recover-a"), 2);
  assert.equal(hits.get("recover-b"), 2);
  assert.equal((await json(`/export/${mediaId}/resume`, "POST", { mode: "media" })).ok, true);
  const exhausted = await waitFor(async () => {
    const job = await json(`/export/${mediaId}`);
    return job.status === "done" && job.progress.mediaRetryResult === "unchanged" && job;
  }, { label: "attempt limit reached without replacing ZIP" });
  assert.equal(hits.get("persistent"), 3);
  assert.equal(exhausted.canRetryMedia, false);
  assert.deepEqual(await download(), improvedZip);
  assert.ok(fake.control.requests().slice(retryStart).every(({ kind, path: route }) => kind !== "api" || !/\/messages$|\/threads/.test(route)));
  console.log(`PASS dashboard media counts updated after ${lag} ms during a >10 s CDN response, media-only retry preserved IDs and ZIP, and attempts capped at 3`);
} finally {
  await app?.close();
  await fake?.close();
}
