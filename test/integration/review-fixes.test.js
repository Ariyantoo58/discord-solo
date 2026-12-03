// The independent review of the 0.3.0 branch (2026-11-27): one case per finding that was fixed, on the whole app
// in-process (harness.js) + the fake Discord + real Postgres. Every REVIEW case fails on the branch head before the
// fixes (a7f3468) for the behaviour, and passes after them.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { q } from "../../src/db/pool.js";
import { startFakeDiscord } from "../fake-discord/index.mjs";
import { asGateway, captureReady, loginFake, sleep, startHarness, waitUntil } from "./harness.js";
import { recreateTestDb } from "./test-db.js";

let fake;
let token;
let ids;
let h = null;

const NO_BIG = { firstDelayMinMs: 3_600_000, firstDelayMaxMs: 3_600_000 };
const FAST_BIG = { firstDelayMinMs: 20, firstDelayMaxMs: 40, pauseMinMs: 250, pauseMaxMs: 300, dwellMinMs: 20, dwellMaxMs: 30, subscribeWaitMs: 500, passiveGraceMs: 0, retryBackoffMs: 100 };
const countIn = async (channelId) => (await q("SELECT count(*)::int AS n FROM message WHERE channel_id = $1", [channelId])).rows[0].n;
const has = async (id) => (await q("SELECT 1 FROM message WHERE id = $1", [id])).rows.length > 0;
const readsOf = (since, path) => fake.control.requests({ since }).filter((r) => r.path === path);

beforeAll(async () => {
  await recreateTestDb();
  await migrate();
  fake = await startFakeDiscord({ port: 18650, seed: 17, options: { captcha: false } });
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

describe("review HIGH 1: the storage guard also holds the catch-up", () => {
  const guarded = (numbers) =>
    startHarness({
      fake,
      token,
      appOptions: { bigServerOptions: { timings: NO_BIG }, storageOptions: { measure: () => ({ ...numbers }), limits: { checkEveryMs: 100 } } },
    });

  it("REVIEW: while storage is paused only DMs (and watched channels) are caught up; an unwatched gap is not read at all, waits, and is read in full once storage is fine", async () => {
    const numbers = { freeBytes: 500 * 1024 ** 3, dbBytes: 1024 ** 3 };
    h = await guarded(numbers);
    await h.connect();
    for (let i = 0; i < 70; i += 1) fake.control.message({ channelId: ids.chGeneral, content: `away while paused #${i + 1}`, silent: true });
    for (let i = 0; i < 30; i += 1) fake.control.message({ channelId: ids.dmB, content: `dm away while paused #${i + 1}`, silent: true });
    const generalBefore = await countIn(ids.chGeneral);
    const dmBefore = await countIn(ids.dmB);
    numbers.freeBytes = 5 * 1024 ** 3; // below the 10 GiB pause line
    await waitUntil(() => h.app.storage.state === "pause", { timeoutMs: 5000, label: "guard paused" });
    const since = Date.now();
    await h.connect();
    await waitUntil(async () => (await countIn(ids.dmB)) >= dmBefore + 30, { timeoutMs: 20_000, label: "the DM caught up while paused" });
    await sleep(1000);
    // 0.3.0 before the review: the unwatched gap was read, nothing stored, and marked done (lost for good)
    expect(readsOf(since, `/api/v9/channels/${ids.chGeneral}/messages`)).toHaveLength(0);
    expect(await countIn(ids.chGeneral)).toBe(generalBefore);
    const { rows } = await q("SELECT state FROM catchup_gap WHERE channel_id = $1 ORDER BY id DESC LIMIT 1", [ids.chGeneral]);
    expect(rows[0]?.state).toBe("pending");
    numbers.freeBytes = 500 * 1024 ** 3;
    await waitUntil(async () => (await countIn(ids.chGeneral)) >= generalBefore + 70, { timeoutMs: 30_000, label: "the waiting gap read after the pause" });
    expect(await countIn(ids.chGeneral)).toBe(generalBefore + 70);
  }, 90_000);

  it("REVIEW: while storage is stopped nothing is read; a DM gap waits and is read in full once storage is fine", async () => {
    const numbers = { freeBytes: 500 * 1024 ** 3, dbBytes: 1024 ** 3 };
    h = await guarded(numbers);
    await h.connect();
    for (let i = 0; i < 40; i += 1) fake.control.message({ channelId: ids.dmB, content: `dm away while full #${i + 1}`, silent: true });
    const dmBefore = await countIn(ids.dmB);
    numbers.freeBytes = 2 * 1024 ** 3; // below the 3 GiB stop line
    await waitUntil(() => h.app.storage.state === "stop", { timeoutMs: 5000, label: "guard stopped" });
    const since = Date.now();
    await h.connect();
    await sleep(1500);
    expect(readsOf(since, `/api/v9/channels/${ids.dmB}/messages`)).toHaveLength(0);
    expect(await countIn(ids.dmB)).toBe(dmBefore);
    numbers.freeBytes = 500 * 1024 ** 3;
    await waitUntil(async () => (await countIn(ids.dmB)) >= dmBefore + 40, { timeoutMs: 30_000, label: "the DM read once storage is fine" });
    expect(await countIn(ids.dmB)).toBe(dmBefore + 40);
  }, 90_000);
});

describe("review HIGH 2: a channel found after READY is measured from before the session", () => {
  it("REVIEW: a forum post made while Solo was away, whose first reply arrives live before the forum is scanned: its first message is caught up and becomes a lead", async () => {
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: NO_BIG } } });
    await h.connect();
    expect((await h.http("/watch", { method: "PUT", body: { items: [{ channelId: ids.forum, leads: true }] } })).status).toBe(200);
    // away: a new post in the watched forum (Solo is not told; the account is not in it, so READY does not list it)
    const post = fake.control.thread({ parentId: ids.forum, name: "Unity developer needed", content: "Hiring: a Unity developer for a 2D mobile game, paid $900", silent: true });
    // the catch-up is held (as after a long outage at the read cap) while the next session starts
    h.app.catchup.stats.pausedUntil = Date.now() + 3_600_000;
    await h.connect();
    const reply = fake.world.createMessage({ channelId: post.thread.id, content: "Interested. Check your DMs." });
    await h.dispatch("MESSAGE_CREATE", asGateway(fake, reply));
    await waitUntil(async () => (await q("SELECT 1 FROM channel WHERE id = $1", [post.thread.id])).rows.length > 0, { timeoutMs: 10_000, label: "the thread looked up" });
    expect(await has(reply.id)).toBe(true);
    // the catch-up goes again (the forum scan sees the thread with the live reply already stored)
    h.app.catchup.stats.pausedUntil = null;
    h.app.catchup.kick();
    await waitUntil(() => has(post.starter.id), { timeoutMs: 15_000, label: "the post's first message caught up" });
    await waitUntil(async () => {
      const { rows } = await q("SELECT source FROM lead WHERE message_id = $1", [post.starter.id]);
      return rows[0]?.source === "gap_backfill";
    }, { timeoutMs: 5_000, label: "the forum starter queued as a lead from gap backfill" });
  }, 60_000);

  it("REVIEW: threads Solo first hears of by THREAD_LIST_SYNC are caught up (what they got while Solo was away)", async () => {
    await q("DELETE FROM watch"); // the forum unwatched: no forum scan would find the post
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: NO_BIG } } });
    await h.connect();
    const post = fake.control.thread({ parentId: ids.forum, name: "discussion while Solo was away", content: "start here", silent: true });
    for (let i = 0; i < 5; i += 1) fake.control.message({ channelId: post.thread.id, content: `away reply #${i + 1}`, silent: true });
    await h.connect();
    await sleep(500);
    expect(await countIn(post.thread.id)).toBe(0);
    const active = fake.world.activeThreads(fake.world.getGuild(ids.guildSmall));
    await h.dispatch("THREAD_LIST_SYNC", { guild_id: ids.guildSmall, threads: active.threads, members: active.members });
    await waitUntil(async () => (await countIn(post.thread.id)) >= 6, { timeoutMs: 15_000, label: "the synced thread caught up" });
    expect(await countIn(post.thread.id)).toBe(6);
  }, 60_000);

  it("REVIEW: a server unavailable at READY (a Discord outage) is caught up when it comes back (GUILD_CREATE)", async () => {
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: NO_BIG } } });
    await h.connect();
    for (let i = 0; i < 12; i += 1) fake.control.message({ channelId: ids.chTiny, content: `away while unavailable #${i + 1}`, silent: true });
    const before = await countIn(ids.chTiny);
    const { ready, supplemental } = await captureReady(fake.origin, token);
    const tiny = ready.guilds.find((g) => String(g.id) === ids.guildTiny);
    const outage = { ...ready, guilds: ready.guilds.map((g) => (String(g.id) === ids.guildTiny ? { id: g.id, unavailable: true } : g)) };
    h.tap.subscribedGuilds.clear();
    await h.dispatch("READY", outage);
    await h.dispatch("READY_SUPPLEMENTAL", supplemental);
    await sleep(500);
    expect(await countIn(ids.chTiny)).toBe(before);
    await h.dispatch("GUILD_CREATE", tiny);
    await waitUntil(async () => (await countIn(ids.chTiny)) >= before + 12, { timeoutMs: 15_000, label: "the returning server caught up" });
    expect(await countIn(ids.chTiny)).toBe(before + 12);
  }, 60_000);
});

describe("review MEDIUM 3 + 4: big servers and lookups", () => {
  it("REVIEW: a big server: what was posted between Discord's last passive update and the subscription is caught up (the first live message records a gap up to itself)", async () => {
    await q("DELETE FROM watch");
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: NO_BIG } } });
    await h.connect();
    const channel = fake.world.channels.get(ids.chMegaChat);
    await h.dispatch("PASSIVE_UPDATE_V2", { guild_id: ids.guildMega, updated_channels: [{ id: ids.chMegaChat, last_message_id: fake.world.lastMessageId(channel) }] });
    await sleep(500);
    // after that update, before Discord's client opens the server: two posts this session is never sent
    const m1 = fake.control.message({ channelId: ids.chMegaChat, content: "posted before the subscription 1", silent: true });
    const m2 = fake.control.message({ channelId: ids.chMegaChat, content: "posted before the subscription 2", silent: true });
    // subscribed: the first live message
    const live = fake.world.createMessage({ channelId: ids.chMegaChat, content: "first live message after the subscription" });
    await h.dispatch("MESSAGE_CREATE", asGateway(fake, live));
    expect(await has(live.id)).toBe(true);
    await waitUntil(async () => (await has(m1.id)) && (await has(m2.id)), { timeoutMs: 15_000, label: "the posts before the subscription" });
  }, 60_000);

  it("REVIEW: with store-all off, a thread in a server with no watched channel is never looked up (its message could not be stored anyway)", async () => {
    await q("DELETE FROM watch");
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: NO_BIG } } });
    h.app.ingest.storeAll = false;
    h.app.catchup.storeAll = false;
    await h.connect();
    const post = fake.control.thread({ parentId: ids.chTiny, name: "new chat", content: "hello everyone", silent: true });
    const reply = fake.world.createMessage({ channelId: post.thread.id, content: "a reply in a thread Solo never saw" });
    const since = Date.now();
    await h.dispatch("MESSAGE_CREATE", asGateway(fake, reply));
    await sleep(1200);
    expect(readsOf(since, `/api/v9/channels/${post.thread.id}`)).toHaveLength(0);
    expect(await has(reply.id)).toBe(false);
  }, 60_000);

  it("REVIEW: reads for unwatched server channels stop at 60% of the monitor's share: a DM gap still goes, the unwatched one waits for the next hour", async () => {
    await q("DELETE FROM watch");
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: NO_BIG } } });
    await h.connect();
    for (let i = 0; i < 20; i += 1) fake.control.message({ channelId: ids.chGeneral, content: `away, share #${i + 1}`, silent: true });
    for (let i = 0; i < 20; i += 1) fake.control.message({ channelId: ids.dmB, content: `dm away, share #${i + 1}`, silent: true });
    const generalBefore = await countIn(ids.chGeneral);
    const dmBefore = await countIn(ids.dmB);
    // the live monitor already read 300 of its 500 this hour (60%)
    const reader = h.app.session.reader;
    const minute = Math.floor(Date.now() / 60_000);
    const add = Math.max(0, 300 - reader.budgetUsage().monitor.hour);
    const bump = (n) => {
      reader._monitorMinutes.set(minute, (reader._monitorMinutes.get(minute) || 0) + n);
      reader._budgetMinutes.set(minute, (reader._budgetMinutes.get(minute) || 0) + n);
    };
    bump(add);
    const since = Date.now();
    await h.connect();
    await waitUntil(async () => (await countIn(ids.dmB)) >= dmBefore + 20, { timeoutMs: 20_000, label: "the DM caught up" });
    await sleep(800);
    expect(readsOf(since, `/api/v9/channels/${ids.chGeneral}/messages`)).toHaveLength(0);
    // an hour later (simulated): the unwatched gap is read to its end
    bump(-add);
    h.app.catchup.kick();
    await waitUntil(async () => (await countIn(ids.chGeneral)) >= generalBefore + 20, { timeoutMs: 20_000, label: "the unwatched gap read later" });
  }, 60_000);

  it("REVIEW: Discord flagging the account during a big-server pass stops the pass at once (no further click)", async () => {
    await q("DELETE FROM setting WHERE key IN ('monitor_big_servers', 'big_server_clicks')");
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: FAST_BIG } } });
    const clicks = [];
    h.app.session.clickGuild = async (guildId) => {
      clicks.push(guildId);
      h.tap.subscribedGuilds.add(guildId);
      // Discord refuses the account right after the first open (B6)
      h.app.session.reader.setBlocked({ code: "account_restricted", kind: "discord_40002", at: new Date().toISOString() });
      return { clicked: true, serverId: guildId };
    };
    h.app.session.returnHome = async () => ({ clicked: true });
    await h.connect();
    await waitUntil(() => clicks.length >= 1, { timeoutMs: 10_000, label: "the first open" });
    await sleep(1500);
    expect(clicks).toHaveLength(1);
    h.app.session.reader.clearBlock();
  }, 30_000);
});

describe("review LOW: smaller fixes", () => {
  it("REVIEW: a 401 (the Discord session expired) is not charged to a gap: it stops the worker and the gap stays pending", async () => {
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: NO_BIG } } });
    h.app.catchup.stop(); // only this test drives the worker's guard
    const { rows } = await q("INSERT INTO catchup_gap (channel_id, after_id, until_id, priority, reason) VALUES (424242, 1, 2, 1, 'test') RETURNING id");
    const gapId = rows[0].id;
    const unauthorized = Object.assign(new Error("unauthorized"), { code: "unauthorized" });
    for (let i = 0; i < 3; i += 1) {
      const { rows: now } = await q("SELECT id, channel_id::text, COALESCE(error, '') AS error FROM catchup_gap WHERE id = $1", [gapId]);
      expect(
        await h.app.catchup._guard(async () => {
          throw unauthorized;
        }, now[0])
      ).toBe("stop");
    }
    const { rows: after } = await q("SELECT state, error FROM catchup_gap WHERE id = $1", [gapId]);
    expect(after[0]).toMatchObject({ state: "pending", error: null });
    await q("DELETE FROM catchup_gap WHERE id = $1", [gapId]);
  });

  it("REVIEW: an edit of an old message in a closed DM does not reopen it; a new message does", async () => {
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: NO_BIG } } });
    await h.connect();
    await h.dispatch("CHANNEL_DELETE", { id: ids.dmB, type: 1 });
    const closedAt = async () => (await q("SELECT closed_at FROM channel WHERE id = $1", [ids.dmB])).rows[0]?.closed_at ?? null;
    expect(await closedAt()).not.toBeNull();
    // an old message Solo never stored (before the first connect), edited now
    const old = fake.world.channels.get(ids.dmB).messages[0];
    expect(await has(old.id)).toBe(false);
    const edited = fake.world.editMessage(ids.dmB, old.id, { content: "an old message, edited now" });
    await h.dispatch("MESSAGE_UPDATE", asGateway(fake, edited));
    expect(await has(old.id)).toBe(true);
    expect(await closedAt()).not.toBeNull();
    const fresh = fake.world.createMessage({ channelId: ids.dmB, content: "a new message reopens the DM" });
    await h.dispatch("MESSAGE_CREATE", asGateway(fake, fresh));
    expect(await closedAt()).toBeNull();
  });

  it("read gaps older than a week are dropped; pending ones are kept (the table does not grow for ever)", async () => {
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: NO_BIG } } });
    h.app.catchup.stop();
    const { rows } = await q(
      `INSERT INTO catchup_gap (channel_id, after_id, until_id, priority, reason, state, updated_at)
       VALUES (515151, 1, 2, 3, 'test', 'done', now() - interval '8 days'), (525252, 1, 2, 3, 'test', 'pending', now() - interval '8 days')
       RETURNING id, state`
    );
    h.app.catchup._prunedAt = 0;
    await h.app.catchup._prune();
    const { rows: left } = await q("SELECT state FROM catchup_gap WHERE id = ANY($1::bigint[])", [rows.map((r) => r.id)]);
    expect(left.map((r) => r.state)).toEqual(["pending"]);
    await q("DELETE FROM catchup_gap WHERE id = ANY($1::bigint[])", [rows.map((r) => r.id)]);
  });

  it("REVIEW: an id above Postgres' bigint range is ignored or refused, never a server error", async () => {
    h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: NO_BIG } } });
    const huge = "9999999999999999999";
    expect((await h.http(`/feed?channelId=${huge}`)).status).toBe(200);
    expect((await h.http(`/feed?guildId=${huge}&before=${huge}`)).status).toBe(200);
    expect((await h.http("/watch", { method: "PUT", body: { items: [{ channelId: huge }] } })).status).toBe(200);
    expect((await h.http(`/leads?before=${"9".repeat(30)}`)).status).toBe(200);
  });
});
