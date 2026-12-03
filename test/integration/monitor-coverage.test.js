// 0.3.0 R1 on the whole app in-process (harness.js) + the fake Discord + real Postgres: the catch-up after a disconnect
// (everything stored, newest-first, no per-channel limit, a live message never hides a gap, inside the read caps),
// big servers (every one opened, paced, capped, back to the DM home; a merely "large" server is not opened; the owner's
// switch), and the storage guard (never fills the disk silently). Every REGRESSION case fails on ff2b45a.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { q } from "../../src/db/pool.js";
import { ReaderError } from "../../src/engine/reader.js";
import { startFakeDiscord } from "../fake-discord/index.mjs";
import { asGateway, captureReady, loginFake, sleep, startHarness, waitUntil } from "./harness.js";
import { recreateTestDb } from "./test-db.js";

let fake;
let token;
let ids;
let h = null;

const countIn = async (channelId) => (await q("SELECT count(*)::int AS n FROM message WHERE channel_id = $1", [channelId])).rows[0].n;
const FAST_BIG = { firstDelayMinMs: 20, firstDelayMaxMs: 40, pauseMinMs: 250, pauseMaxMs: 300, dwellMinMs: 20, dwellMaxMs: 30, subscribeWaitMs: 500, passiveGraceMs: 0, retryBackoffMs: 100 };
const NO_BIG = { firstDelayMinMs: 3_600_000, firstDelayMaxMs: 3_600_000 };

beforeAll(async () => {
  await recreateTestDb();
  await migrate();
  fake = await startFakeDiscord({ port: 18650, seed: 9, options: { captcha: false } });
  ids = fake.world.summary().ids;
  token = await loginFake(fake);
});

afterEach(async () => {
  await h?.app.close();
  h = null;
});

afterAll(async () => {
  await fake?.close();
});

describe("R1: the catch-up after a disconnect", () => {
  it("REGRESSION: everything stored is caught up (a 620-message DM gap, an unwatched channel), newest-first 50 per page, and a live message right after READY does not hide the gap", async () => {
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: NO_BIG } } });
    await h.connect(); // first connect: nothing to catch up
    // Solo is away: 620 messages in a DM, 30 in an unwatched server channel
    for (let i = 0; i < 620; i += 1) fake.control.message({ channelId: ids.dmB, content: `away #${i + 1}`, silent: true });
    for (let i = 0; i < 30; i += 1) fake.control.message({ channelId: ids.chGeneral, content: `away general #${i + 1}`, silent: true });
    const dmBefore = await countIn(ids.dmB);
    const generalBefore = await countIn(ids.chGeneral);
    const since = Date.now();
    // a fresh session, and a live message in the same DM right behind its READY
    const { ready, supplemental } = await captureReady(fake.origin, token);
    const live = fake.world.createMessage({ channelId: ids.dmB, content: "live, right after READY" });
    h.app.session.emit("dispatch", { t: "READY", d: ready, receivedAt: Date.now() });
    h.app.session.emit("dispatch", { t: "READY_SUPPLEMENTAL", d: supplemental, receivedAt: Date.now() });
    h.app.session.emit("dispatch", { t: "MESSAGE_CREATE", d: asGateway(fake, live), receivedAt: Date.now() });
    await h.app.ingest._chain;
    await waitUntil(async () => (await countIn(ids.dmB)) >= dmBefore + 621 && (await countIn(ids.chGeneral)) >= generalBefore + 30, {
      timeoutMs: 60_000,
      label: "the whole gap caught up",
    });
    expect(await countIn(ids.dmB)).toBe(dmBefore + 621);
    expect(await countIn(ids.chGeneral)).toBe(generalBefore + 30);
    // like the official client scrolling up: before=, 50 per page (0.2.0: after=, 100 per page, 5 pages)
    const reads = fake.control.requests({ since }).filter((r) => r.path === `/api/v9/channels/${ids.dmB}/messages`);
    expect(reads.length).toBeGreaterThanOrEqual(13);
    expect(reads.every((r) => r.query?.limit === "50" && /^\d+$/.test(r.query?.before || "") && r.query?.after === undefined)).toBe(true);
    // counted against the read caps, as the live monitor's share
    const usage = h.app.session.reader.budgetUsage();
    expect(usage.monitor?.hour).toBeGreaterThanOrEqual(reads.length);
    expect(usage.hour).toBeGreaterThanOrEqual(reads.length);
    // backfilled messages are marked as such
    const { rows } = await q("SELECT count(*)::int AS n FROM message WHERE channel_id = $1 AND source = 'backfill'", [ids.dmB]);
    expect(rows[0].n).toBe(620);
  }, 90_000);

  it("REGRESSION: the catch-up stays inside the read caps: at the cap it pauses (the gap stays pending) and finishes later", async () => {
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: NO_BIG } } });
    await h.connect();
    for (let i = 0; i < 300; i += 1) fake.control.message({ channelId: ids.dmLong, content: `away long #${i + 1}`, silent: true });
    const before = await countIn(ids.dmLong);
    const reader = h.app.session.reader;
    const used = reader.budgetUsage().hour;
    reader.budget.perHour = used + 3; // three more reads this hour, then the cap
    reader.budget.monitorHour = used + 3;
    await h.connect();
    await sleep(1500);
    const capped = await countIn(ids.dmLong);
    expect(capped - before).toBeLessThanOrEqual(150); // 3 pages of 50
    expect(capped - before).toBeGreaterThan(0);
    expect(reader.budgetUsage().hour).toBeLessThanOrEqual(used + 3);
    const { rows } = await q("SELECT state FROM catchup_gap WHERE channel_id = $1 ORDER BY id DESC LIMIT 1", [ids.dmLong]);
    expect(rows[0]?.state).toBe("pending");
    // an hour later (simulated): the caps free up and the same gap is read to its end
    reader.budget.perHour = 1000;
    reader.budget.monitorHour = 500;
    h.app.catchup.stats.pausedUntil = null;
    h.app.catchup.kick();
    await waitUntil(async () => (await countIn(ids.dmLong)) >= before + 300, { timeoutMs: 30_000, label: "gap finished" });
    expect(await countIn(ids.dmLong)).toBe(before + 300);
  }, 90_000);
});

describe("new forum post missing its Gateway starter", () => {
  it("tries the browser before fetching only the starter, sends it to Live, and ignores a late duplicate", async () => {
    const attempted = [];
    h = await startHarness({
      fake, token, appOptions: {
        bigServerOptions: { timings: NO_BIG },
        catchupOptions: { readForumStarter: async ({ threadId }) => {
          attempted.push(threadId);
          throw new ReaderError("history_timeout");
        } },
      },
    });
    await h.connect();
    const since = Date.now();
    const { thread, starter } = fake.world.createThread({ parentId: ids.forum, name: "Forum fallback", content: "the actual starter" });
    fake.world.createMessage({ channelId: thread.id, content: "newer reply already in Discord" });
    const pushed = [];
    const broadcast = h.app.hub.broadcast;
    h.app.hub.broadcast = (type, data) => {
      if (type === "feed.message" && data.channelId === thread.id) pushed.push(data);
      return broadcast(type, data);
    };

    await h.dispatch("THREAD_CREATE", { ...fake.world.serializeThread(thread), newly_created: true });
    await waitUntil(() => pushed.length > 0, { label: "forum starter published to Live" });
    expect(attempted).toEqual([thread.id]);
    expect(pushed).toMatchObject([{ id: starter.id, parentId: ids.forum, source: "backfill", content: "the actual starter" }]);
    const reads = fake.control.requests({ since }).filter((r) => r.path === `/api/v9/channels/${thread.id}/messages`);
    expect(reads.map((r) => r.query)).toEqual([{ before: (BigInt(starter.id) + 1n).toString(), limit: "1" }]);

    await h.dispatch("MESSAGE_CREATE", asGateway(fake, starter));
    expect(pushed).toHaveLength(1);
    expect((await h.http(`/feed?channelId=${ids.forum}`)).json.filter((m) => m.channelId === thread.id)).toMatchObject([
      { id: starter.id, content: "the actual starter", source: "backfill" },
    ]);
  });

  it("stores an early reply as a reply and finds the actual starter", async () => {
    h = await startHarness({
      fake, token, appOptions: {
        bigServerOptions: { timings: NO_BIG },
        catchupOptions: { readForumStarter: async ({ threadId }) => ({
          status: "found", pages: 1, message: asGateway(fake, fake.world.findMessage(threadId, threadId)),
        }) },
      },
    });
    await h.connect();
    await h.http("/watch", { method: "PUT", body: { items: [{ channelId: ids.forum, leads: true }] } });
    const { thread, starter } = fake.world.createThread({ parentId: ids.forum, name: "Actual forum title", content: "actual forum post" });
    const reply = fake.world.createMessage({ channelId: thread.id, content: "this is a reply" });

    await h.dispatch("THREAD_CREATE", { ...fake.world.serializeThread(thread), newly_created: true, first_message: asGateway(fake, reply) });
    await h.dispatch("MESSAGE_CREATE", asGateway(fake, reply));
    await waitUntil(async () => (await countIn(thread.id)) === 2, { label: "forum starter recovered after the early reply" });
    await waitUntil(async () => (await q("SELECT id FROM lead WHERE message_id = $1", [starter.id])).rowCount, { label: "lead for the real starter" });
    const { rows } = await q("SELECT message_id::text, thread_title FROM lead WHERE channel_id = $1", [thread.id]);
    expect(rows).toEqual([{ message_id: starter.id, thread_title: "Actual forum title" }]);
  });

  it("honors browser access errors and rate limits without using the API fallback", async () => {
    let result = { status: "no_access", pages: 0 };
    const attempted = new Set();
    h = await startHarness({
      fake, token, appOptions: {
        bigServerOptions: { timings: NO_BIG },
        catchupOptions: { timings: { idleMs: 200 }, readForumStarter: async ({ threadId }) => {
          attempted.add(threadId);
          if (result instanceof Error) throw result;
          return result;
        } },
      },
    });
    await h.connect();
    const since = Date.now();
    const announce = async (name) => {
      const { thread } = fake.world.createThread({ parentId: ids.forum, name, content: "starter" });
      await h.dispatch("THREAD_CREATE", { ...fake.world.serializeThread(thread), newly_created: true });
      return thread.id;
    };
    const denied = await announce("Forum access denied");
    await waitUntil(async () => (await q("SELECT state FROM catchup_gap WHERE channel_id=$1", [denied])).rows[0]?.state === "no_access");
    result = new ReaderError("browser_rate_limited", { status: 429 });
    const throttled = await announce("Forum exceeded rate limit");
    await waitUntil(() => attempted.has(throttled) && h.app.catchup.stats.lastError === "rate_limited");
    const [{ state, error }] = (await q("SELECT state, error FROM catchup_gap WHERE channel_id=$1", [throttled])).rows;
    expect({ state, error }).toEqual({ state: "pending", error: null });
    const reads = fake.control.requests({ since });
    expect(reads.some(({ path }) => path.endsWith(`/${denied}/messages`) || path.endsWith(`/${throttled}/messages`))).toBe(false);

    await h.dispatch("MESSAGE_CREATE", asGateway(fake, fake.world.findMessage(throttled, throttled)));
    await waitUntil(async () => (await q("SELECT state FROM catchup_gap WHERE channel_id=$1", [throttled])).rows[0]?.state === "done");
  });
});

it("recovers silent replies from each watched forum without scanning unwatched forums", async () => {
  h = await startHarness({
    fake,
    token,
    appOptions: { bigServerOptions: { timings: NO_BIG }, catchupOptions: { timings: { idleMs: 100, forumScanMs: 180 } } },
  });
  await h.connect();
  const posts = [];
  for (const name of ["first-watched-forum", "second-watched-forum", "unwatched-forum"]) {
    const forum = fake.world.createChannel({ guildId: ids.guildSmall, name, type: 15 });
    await h.dispatch("CHANNEL_CREATE", fake.world.serializeGuildChannel(forum));
    const { thread, starter } = fake.world.createThread({ parentId: forum.id, name: "Existing post", content: "starter" });
    await h.dispatch("THREAD_CREATE", { ...fake.world.serializeThread(thread), newly_created: true, first_message: asGateway(fake, starter) });
    const reply = fake.world.createMessage({ channelId: thread.id, content: `silent reply in ${name}` });
    posts.push({ forum, thread, reply });
  }
  const watched = posts.slice(0, 2);
  const since = Date.now();
  const response = await h.http("/watch", { method: "PUT", body: { items: watched.map(({ forum }) => ({ channelId: forum.id })) } });
  expect(response.status).toBe(200);

  for (const { forum, thread, reply } of watched) {
    await waitUntil(async () => (await countIn(thread.id)) === 2, { label: `reply in ${forum.name}` });
    const feed = (await h.http(`/feed?channelId=${forum.id}&kind=watched`)).json;
    expect(feed.find((message) => message.id === reply.id)).toMatchObject({ source: "backfill", parentId: forum.id });
    await h.dispatch("MESSAGE_CREATE", asGateway(fake, reply));
    expect(await countIn(thread.id)).toBe(2);
  }

  expect(await countIn(posts[2].thread.id)).toBe(1);
  const scanned = new Set(fake.control.requests({ since }).map((request) => request.path));
  for (const { forum } of watched) expect(scanned.has(`/api/v9/channels/${forum.id}/threads/search`)).toBe(true);
  expect(scanned.has(`/api/v9/channels/${posts[2].forum.id}/threads/search`)).toBe(false);
});

describe("R1: big servers", () => {
  /** Each case starts from the defaults: the switch on, no opens counted, nothing watched. */
  async function freshBig(timings = FAST_BIG) {
    await q("DELETE FROM setting WHERE key IN ('monitor_big_servers', 'big_server_clicks')");
    await q("DELETE FROM watch");
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings } } });
  }

  function mockClicks() {
    const events = [];
    h.app.session.clickGuild = async (guildId) => {
      events.push({ kind: "click", guildId, at: Date.now() });
      h.tap.subscribedGuilds.add(guildId); // Discord's client sends its op 37
      return { clicked: true, serverId: guildId };
    };
    h.app.session.returnHome = async () => {
      events.push({ kind: "home", at: Date.now() });
      return { clicked: true };
    };
    return events;
  }

  it("REGRESSION: every big server is opened, one at a time with a pause, back to the DM home after each; a merely 'large' server is not", async () => {
    await freshBig();
    // a watched channel in the 5,000-member server (Discord marks it `large`, but it streams to everyone)
    const events = mockClicks();
    await h.connect();
    await h.http("/watch", { method: "PUT", body: { items: [{ channelId: ids.chMidChat }] } });
    await waitUntil(() => events.filter((e) => e.kind === "click").length >= 2, { timeoutMs: 10_000, label: "two opens" });
    await sleep(800);
    const clicks = events.filter((e) => e.kind === "click");
    expect(clicks.map((c) => c.guildId).sort()).toEqual([ids.guildLarge, ids.guildMega].sort());
    // after each open, back to the Direct Messages home before the next one, and a pause between two opens
    expect(events.map((e) => e.kind)).toEqual(["click", "home", "click", "home"]);
    expect(clicks[1].at - clicks[0].at).toBeGreaterThanOrEqual(FAST_BIG.pauseMinMs);
    const status = (await h.http("/status")).json;
    expect(status.monitor.bigServers).toMatchObject({ enabled: true, bigServers: 2, subscribed: 2 });
  });

  it("REGRESSION: at most maxOpensPerHour opens in a rolling hour; the rest waits", async () => {
    await freshBig({ ...FAST_BIG, maxOpensPerHour: 1 });
    const events = mockClicks();
    await h.connect();
    await waitUntil(() => events.some((e) => e.kind === "click"), { timeoutMs: 10_000, label: "first open" });
    await sleep(1500);
    expect(events.filter((e) => e.kind === "click")).toHaveLength(1);
    const status = (await h.http("/status")).json.monitor.bigServers;
    expect(status).toMatchObject({ opensLastHour: 1, maxOpensPerHour: 1, subscribed: 1 });
  });

  it("REGRESSION: 'Monitor large servers too' off = only big servers with a watched channel are opened", async () => {
    await freshBig();
    expect((await h.http("/settings/monitor", { method: "PUT", body: { bigServers: false } })).status).toBe(200);
    const events = mockClicks();
    await h.connect();
    await sleep(800); // the session's pass: no watched big server yet -> nothing opened
    expect(events.filter((e) => e.kind === "click")).toEqual([]);
    await h.http("/watch", { method: "PUT", body: { items: [{ channelId: ids.chLargeHiring }] } });
    await waitUntil(() => events.some((e) => e.kind === "click"), { timeoutMs: 10_000, label: "an open" });
    await sleep(1000);
    expect(events.filter((e) => e.kind === "click").map((e) => e.guildId)).toEqual([ids.guildLarge]);
    expect((await h.http("/settings/monitor")).json.bigServers.enabled).toBe(false);
  });

  it("a passive update for an opened server (Discord: not subscribed) reopens it, at most attemptsPerSession times", async () => {
    await freshBig({ ...FAST_BIG, attemptsPerSession: 2 });
    const events = mockClicks();
    await h.connect();
    await waitUntil(() => events.filter((e) => e.kind === "click").length >= 2, { timeoutMs: 10_000, label: "pass done" });
    await sleep(500);
    const passive = { guild_id: ids.guildMega, updated_channels: [{ id: ids.chMegaChat, last_message_id: fake.world.lastMessageId(fake.world.channels.get(ids.chMegaChat)) }] };
    for (let i = 0; i < 4; i += 1) {
      await h.dispatch("PASSIVE_UPDATE_V2", passive);
      await sleep(400);
    }
    const megaClicks = events.filter((e) => e.kind === "click" && e.guildId === ids.guildMega);
    expect(megaClicks).toHaveLength(2);
  });
});

describe("R1: the storage guard", () => {
  it("REGRESSION: low disk -> unwatched server messages are not stored (still shown live), DMs + watched are; it is visible; ok -> stored again", async () => {
    const numbers = { freeBytes: 500 * 1024 ** 3, dbBytes: 1024 ** 3 };
    h = await startHarness({
      fake,
      token,
      appOptions: { bigServerOptions: { timings: NO_BIG }, storageOptions: { measure: () => ({ ...numbers }), limits: { checkEveryMs: 100 } } },
    });
    await h.connect();
    await h.http("/watch", { method: "PUT", body: { items: [{ channelId: ids.chJobs }] } });
    const pushed = [];
    const original = h.app.hub.broadcast;
    h.app.hub.broadcast = (type, data) => {
      if (type === "feed.message") pushed.push(data);
      return original.call(h.app.hub, type, data);
    };
    numbers.freeBytes = 5 * 1024 ** 3; // below the 10 GiB pause line
    await waitUntil(async () => (await h.http("/status")).json.storage?.state === "pause", { timeoutMs: 5000, label: "guard paused" });
    const unwatched = fake.world.createMessage({ channelId: ids.chGeneral, content: "disk is low" });
    const dm = fake.world.createMessage({ channelId: ids.dmB, content: "a DM while the disk is low" });
    const watched = fake.world.createMessage({ channelId: ids.chJobs, content: "a watched post while the disk is low" });
    for (const r of [unwatched, dm, watched]) await h.dispatch("MESSAGE_CREATE", asGateway(fake, r));
    const has = async (id) => (await q("SELECT 1 FROM message WHERE id = $1", [id])).rows.length > 0;
    expect(await has(unwatched.id)).toBe(false);
    expect(await has(dm.id)).toBe(true);
    expect(await has(watched.id)).toBe(true);
    expect(pushed.find((p) => p.id === unwatched.id)).toMatchObject({ notStored: true });
    const status = (await h.http("/status")).json;
    expect(status.storage).toMatchObject({ state: "pause", reason: "disk_low", skipped: 1 });
    expect(status.storage.freeBytes).toBe(5 * 1024 ** 3);
    const events = await h.http("/health/events?limit=20");
    expect(events.json.some((e) => e.kind === "storage" && e.detail?.state === "pause")).toBe(true);
    // the disk is fine again: everything is stored again
    numbers.freeBytes = 500 * 1024 ** 3;
    await waitUntil(async () => (await h.http("/status")).json.storage?.state === "ok", { timeoutMs: 5000, label: "guard ok" });
    const after = fake.world.createMessage({ channelId: ids.chGeneral, content: "disk is fine again" });
    await h.dispatch("MESSAGE_CREATE", asGateway(fake, after));
    expect(await has(after.id)).toBe(true);
    h.app.hub.broadcast = original;
  });

  it("REGRESSION: nearly full -> nothing new is stored; a database over its cap pauses like low disk", async () => {
    const numbers = { freeBytes: 2 * 1024 ** 3, dbBytes: 1024 ** 3 };
    h = await startHarness({
      fake,
      token,
      appOptions: { bigServerOptions: { timings: NO_BIG }, storageOptions: { measure: () => ({ ...numbers }), limits: { checkEveryMs: 100 } } },
    });
    await h.connect();
    await waitUntil(async () => (await h.http("/status")).json.storage?.state === "stop", { timeoutMs: 5000, label: "guard stopped" });
    const dm = fake.world.createMessage({ channelId: ids.dmB, content: "a DM while the disk is full" });
    await h.dispatch("MESSAGE_CREATE", asGateway(fake, dm));
    expect((await q("SELECT 1 FROM message WHERE id = $1", [dm.id])).rows).toHaveLength(0);
    numbers.freeBytes = 500 * 1024 ** 3;
    numbers.dbBytes = 41 * 1024 ** 3; // over the 40 GiB default cap
    await waitUntil(async () => (await h.http("/status")).json.storage?.state === "pause", { timeoutMs: 5000, label: "db cap" });
    expect((await h.http("/status")).json.storage.reason).toBe("db_cap");
  });
});
