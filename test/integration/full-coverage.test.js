// 0.3.0 "full coverage" (the CEO's three requirements), on the whole app in-process (harness.js) + the fake Discord +
// real Postgres. R1: every incoming message is stored and in the Live feed (with its filters), a reply in a thread Solo
// never saw is resolved with one read, edits of messages Solo never had are kept, the edit time survives a reload.
// R2: the export's DM list = the Direct Messages panel (lazy DMs in, message / spam requests out unless opted in,
// DMs closed while Solo was away out, reopened ones back), READY partial guilds and channels deleted while away,
// an honest estimate. Every REGRESSION case fails on ff2b45a for the behaviour.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { q } from "../../src/db/pool.js";
import { HISTORY_SCROLL_WAIT_MS } from "../../src/export/browser-history.js";
import { estimateExport, readDurationMs } from "../../src/export/harvest.js";
import { bumpChannelLastMessage, upsertMessages } from "../../src/store/discord-store.js";
import { startFakeDiscord } from "../fake-discord/index.mjs";
import { historyDouble } from "./browser-history-double.js";
import { asGateway, loginFake, startHarness, waitUntil } from "./harness.js";
import { recreateTestDb } from "./test-db.js";

let fake;
let h;
let summary;
let ids;

const stored = async (id) => (await q("SELECT id::text, source, edited_at, raw FROM message WHERE id = $1", [id])).rows[0] || null;

async function exportDmIds(options) {
  const job = await h.app.exporter.create({ scope: "all", servers: "none", includeMedia: false, confirm: true, ...options });
  await waitUntil(async () => ["done", "failed"].includes((await h.app.exporter.get(job.id)).status), { timeoutMs: 120_000, label: "export done" });
  const done = await h.app.exporter.get(job.id);
  expect(done.status).toBe("done");
  const { rows } = await q(
    "SELECT ec.channel_id::text AS id FROM export_cursor ec JOIN channel c ON c.id = ec.channel_id WHERE ec.job_id = $1 AND c.kind IN ('dm', 'group_dm')",
    [job.id]
  );
  return rows.map((r) => r.id).sort();
}

beforeAll(async () => {
  await recreateTestDb();
  await migrate();
  fake = await startFakeDiscord({ port: 18650, seed: 5, options: { captcha: false } });
  summary = fake.world.summary();
  ids = summary.ids;
  const token = await loginFake(fake);
  // big servers are not this file's subject: their pass waits an hour
  h = await startHarness({ fake, token, appOptions: { bigServerOptions: { timings: { firstDelayMinMs: 3_600_000, firstDelayMaxMs: 3_600_000 } } } });
  h.app.exporter.history = historyDouble((path, query, signal) => h.app.session.reader.get(path, query, { signal, budget: "export" }));
  await h.connect();
});

afterAll(async () => {
  await h?.app.close();
  await fake?.close();
});

describe("R1: every incoming message, live", () => {
  it("REGRESSION: a message in an UNWATCHED server channel is stored and pushed to the Live feed (store-all is the default)", async () => {
    const pushed = [];
    const off = h.app.hub.broadcast;
    h.app.hub.broadcast = (type, data) => {
      if (type === "feed.message") pushed.push(data);
      return off.call(h.app.hub, type, data);
    };
    const record = fake.world.createMessage({ channelId: ids.chGeneral, content: "unwatched hello" });
    await h.dispatch("MESSAGE_CREATE", asGateway(fake, record));
    h.app.hub.broadcast = off;
    expect(await stored(record.id)).toMatchObject({ source: "realtime" });
    expect(pushed.map((p) => p.id)).toContain(record.id);
    const feed = await h.http("/feed?limit=20");
    expect(feed.json.map((f) => f.id)).toContain(record.id);
  });

  it("REGRESSION: the feed filters by server, channel (+ its threads), DMs only and 'watched only'", async () => {
    expect((await h.http("/watch", { method: "PUT", body: { items: [{ channelId: ids.chDev }] } })).status).toBe(200);
    const inDev = fake.world.createMessage({ channelId: ids.chDev, content: "watched dev post" });
    const inThread = fake.world.createMessage({ channelId: ids.threadDev, content: "watched thread reply" });
    const inGeneral = fake.world.createMessage({ channelId: ids.chGeneral, content: "unwatched general post" });
    const inTiny = fake.world.createMessage({ channelId: ids.chTiny, content: "another server" });
    const inDm = fake.world.createMessage({ channelId: ids.dmB, content: "a DM" });
    for (const r of [inDev, inThread, inGeneral, inTiny, inDm]) await h.dispatch("MESSAGE_CREATE", asGateway(fake, r));
    const idsOf = async (qs) => (await h.http(`/feed?limit=100&${qs}`)).json.map((f) => f.id);
    const watched = await idsOf("kind=watched");
    expect(watched).toEqual(expect.arrayContaining([inDev.id, inThread.id]));
    expect(watched).not.toContain(inGeneral.id);
    expect(watched).not.toContain(inDm.id);
    const small = await idsOf(`guildId=${ids.guildSmall}`);
    expect(small).toEqual(expect.arrayContaining([inDev.id, inGeneral.id]));
    expect(small).not.toContain(inTiny.id);
    expect(small).not.toContain(inDm.id);
    const dev = await idsOf(`channelId=${ids.chDev}`);
    expect(dev).toEqual(expect.arrayContaining([inDev.id, inThread.id]));
    expect(dev).not.toContain(inGeneral.id);
    const dms = await idsOf("kind=dm");
    expect(dms).toContain(inDm.id);
    expect(dms).not.toContain(inDev.id);
    const item = (await h.http(`/feed?limit=100&channelId=${ids.chDev}`)).json.find((f) => f.id === inThread.id);
    expect(item).toMatchObject({ watched: true, parentName: "dev" });
  });

  it("REGRESSION: a reply in a thread Solo never saw is stored, its parent is read ONCE, and it counts as the watched parent's", async () => {
    // the thread exists on Discord, Solo was never told (not joined, not in READY)
    const { thread } = fake.control.thread({ parentId: ids.chDev, name: "unknown new thread", content: "starter", silent: true });
    const since = Date.now();
    const messages = [];
    h.app.ingest.on("message", (e) => messages.push(e));
    const reply = fake.world.createMessage({ channelId: thread.id, content: "reply in a previously unknown thread" });
    const reply2 = fake.world.createMessage({ channelId: thread.id, content: "second reply" });
    await h.dispatch("MESSAGE_CREATE", asGateway(fake, reply));
    await h.dispatch("MESSAGE_CREATE", asGateway(fake, reply2));
    expect(await stored(reply.id)).toBeTruthy();
    await waitUntil(async () => (await q("SELECT parent_id::text FROM channel WHERE id = $1", [thread.id])).rows[0]?.parent_id === ids.chDev, { label: "thread resolved" });
    const lookups = fake.control.requests({ since }).filter((r) => r.path === `/api/v9/channels/${thread.id}`);
    expect(lookups).toHaveLength(1); // one read for the thread, not one per message
    await waitUntil(() => messages.some((e) => e.message.id === reply.id && e.decision?.watched === true), { label: "decided as watched" });
    const watched = (await h.http("/feed?limit=100&kind=watched")).json.map((f) => f.id);
    expect(watched).toEqual(expect.arrayContaining([reply.id, reply2.id]));
  });

  it("REGRESSION: an edit of a message Solo never had is stored as its edited version; the edited label survives a reload", async () => {
    const record = fake.world.createMessage({ channelId: ids.chJobs, content: "posted while Solo was away" });
    fake.world.editMessage(ids.chJobs, record.id, { content: "edited after Solo came back" });
    await h.dispatch("MESSAGE_UPDATE", asGateway(fake, record));
    const row = await stored(record.id);
    expect(row).toBeTruthy();
    expect(row.raw.content).toBe("edited after Solo came back");
    expect(row.edited_at).toBeTruthy();
    // a stored message edited live: after a reload (the feed API), the row still carries its edit time
    const live = fake.world.createMessage({ channelId: ids.dmB, content: "before the edit" });
    await h.dispatch("MESSAGE_CREATE", asGateway(fake, live));
    fake.world.editMessage(ids.dmB, live.id, { content: "after the edit" });
    await h.dispatch("MESSAGE_UPDATE", asGateway(fake, live));
    const items = (await h.http("/feed?limit=200")).json;
    expect(items.find((f) => f.id === live.id)).toMatchObject({ content: "after the edit" });
    expect(items.find((f) => f.id === live.id).editedAt).toBeTruthy();
    expect(items.find((f) => f.id === record.id).editedAt).toBeTruthy();
  });

  it("a partial edit (no author / content, e.g. an embed refresh) of a message Solo never had is not stored", async () => {
    const record = fake.world.createMessage({ channelId: ids.chJobs, content: "link post" });
    await h.dispatch("MESSAGE_UPDATE", { id: record.id, channel_id: ids.chJobs, guild_id: ids.guildSmall, embeds: [] });
    expect(await stored(record.id)).toBeNull();
  });
});

describe("R2: the DM list equals the Direct Messages panel", () => {
  it("REGRESSION: READY_SUPPLEMENTAL's lazy DM is stored; requests and spam are flagged and left out of the export", async () => {
    const { rows } = await q("SELECT id::text, message_request, spam, closed_at FROM channel WHERE kind IN ('dm', 'group_dm')");
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.has(ids.dmLazy)).toBe(true);
    expect(byId.get(ids.dmRequest)).toMatchObject({ message_request: true, spam: false });
    expect(byId.get(ids.dmSpam)).toMatchObject({ spam: true });
    expect(byId.has(ids.dmClosed)).toBe(false); // closed before Solo ever connected: in no READY
    expect(await exportDmIds({})).toEqual([...fake.world.summary().dmPanel].sort());
  });

  it("message and spam requests only with the opt-in", async () => {
    const withRequests = await exportDmIds({ includeRequests: true });
    expect(withRequests).toEqual(expect.arrayContaining([ids.dmRequest, ids.dmSpam, ids.dmLazy]));
  });

  it("REGRESSION: a DM closed on another device while Solo was away is closed after the next READY; a new message reopens it", async () => {
    fake.control.dmClose({ channelId: ids.dmBot, silent: true }); // Solo is away: no CHANNEL_DELETE reaches it
    await h.connect(); // a fresh session: READY + READY_SUPPLEMENTAL without it
    const closed = (await q("SELECT closed_at FROM channel WHERE id = $1", [ids.dmBot])).rows[0];
    expect(closed.closed_at).toBeTruthy();
    expect(await exportDmIds({})).not.toContain(ids.dmBot);
    expect(await exportDmIds({})).toEqual([...fake.world.summary().dmPanel].sort());
    // a message in it puts it back in the panel (Discord sends only the MESSAGE_CREATE here)
    const record = fake.world.createMessage({ channelId: ids.dmBot, content: "hello again" });
    await h.dispatch("MESSAGE_CREATE", asGateway(fake, record));
    expect((await q("SELECT closed_at FROM channel WHERE id = $1", [ids.dmBot])).rows[0].closed_at).toBeNull();
    expect(await exportDmIds({})).toContain(ids.dmBot);
  });

  it("a DM closed live (CHANNEL_DELETE of a private channel) is closed, not deleted, and CHANNEL_CREATE reopens it", async () => {
    await h.dispatch("CHANNEL_DELETE", fake.control.dmClose({ channelId: ids.dmXss, silent: true }));
    const row = (await q("SELECT closed_at, deleted_at FROM channel WHERE id = $1", [ids.dmXss])).rows[0];
    expect(row.closed_at).toBeTruthy();
    expect(row.deleted_at).toBeNull();
    await h.dispatch("CHANNEL_CREATE", fake.control.dmOpen({ channelId: ids.dmXss, silent: true }));
    expect((await q("SELECT closed_at FROM channel WHERE id = $1", [ids.dmXss])).rows[0].closed_at).toBeNull();
  });
});

describe("R2: READY structure", () => {
  it("REGRESSION: a full READY marks a channel deleted while Solo was away; a channel created meanwhile is stored", async () => {
    const created = fake.control.channelCreate({ guildId: ids.guildSmall, name: "created-while-away", silent: true });
    fake.control.channelDelete({ channelId: ids.chHtml, silent: true });
    await h.connect();
    const rows = (await q("SELECT id::text, deleted_at FROM channel WHERE id = ANY($1::bigint[])", [[created.id, ids.chHtml]])).rows;
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(created.id)?.deleted_at).toBeNull();
    expect(byId.get(ids.chHtml)?.deleted_at).toBeTruthy();
  });

  it("REGRESSION: a partial READY guild applies its changed / deleted channels and keeps what it does not carry", async () => {
    const before = (await q("SELECT icon, name, raw->'properties'->>'name' AS pname FROM guild WHERE id = $1", [ids.guildTiny])).rows[0];
    expect(before.icon).toBeTruthy();
    const version = fake.world.guilds.get(ids.guildTiny).version;
    const added = fake.control.channelCreate({ guildId: ids.guildTiny, name: "kanal-parsial", silent: true });
    fake.control.channelDelete({ channelId: ids.chTiny, silent: true });
    const { ready } = await h.connect({ guildVersions: { [ids.guildTiny]: version } });
    expect(ready.guilds.find((g) => g.id === ids.guildTiny).data_mode).toBe("partial");
    const after = (await q("SELECT icon, name, raw->'properties'->>'name' AS pname FROM guild WHERE id = $1", [ids.guildTiny])).rows[0];
    expect(after).toEqual(before); // nothing blanked by the partial guild
    const rows = (await q("SELECT id::text, deleted_at, name FROM channel WHERE id = ANY($1::bigint[])", [[added.id, ids.chTiny]])).rows;
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(added.id)).toMatchObject({ name: "kanal-parsial", deleted_at: null });
    expect(byId.get(ids.chTiny)?.deleted_at).toBeTruthy();
    // the server is not "lost" and its other structure is intact
    expect((await q("SELECT present FROM guild WHERE id = $1", [ids.guildTiny])).rows[0].present).toBe(true);
  });
});

describe("R2: an honest export estimate", () => {
  it("estimates supplemental reads for 50 messages and browser pagination for a seven-day DM export", async () => {
    const messages = Array.from({ length: 60 }, () => asGateway(fake, fake.world.createMessage({ channelId: ids.dmB, content: "DM estimate fixture" })));
    await upsertMessages(messages, "realtime");
    await bumpChannelLastMessage(ids.dmB, messages.at(-1).id);

    const latest = await h.http("/export/estimate", { method: "POST", body: { scope: "latest", includeMedia: false } });
    expect(latest.status).toBe(200);
    expect(latest.json.messageLimit).toBe(50);
    expect(latest.json.calls.min).toBe(latest.json.channels);
    expect(latest.json.calls.likely).toBeGreaterThan(latest.json.calls.min);
    expect(latest.json.calls.likely).toBeLessThanOrEqual(latest.json.channels * 2);
    expect(latest.json.duration.basis).toBe("estimated");
    const latestReadMs = readDurationMs(latest.json.calls.likely, latest.json.caps);
    expect(latest.json.duration.likelyMs - latestReadMs).toBeGreaterThan(0);
    expect(latest.json.duration.likelyMs - latestReadMs).toBeLessThan(HISTORY_SCROLL_WAIT_MS);

    const recent = await h.http("/export/estimate", { method: "POST", body: { scope: "recent", days: 7, includeMedia: false } });
    expect(recent.status).toBe(200);
    expect(recent.json.threadParents).toBe(0);
    expect(recent.json.messages.known).toBeGreaterThanOrEqual(60);
    expect(recent.json.calls.likely).toBeGreaterThan(recent.json.channels);
    expect(recent.json.unknownChannels).toBeGreaterThan(0);
    expect(recent.json.duration.basis).toBe("minimum");
    const recentReadMs = readDurationMs(recent.json.calls.likely, recent.json.caps);
    expect(recent.json.duration.likelyMs - recentReadMs).toBeGreaterThanOrEqual(HISTORY_SCROLL_WAIT_MS);
  });

  it("reports unscanned threads as uncertainty and keeps the rolling read caps in a full export", async () => {
    const estimate = await estimateExport({ scope: "all", includeMedia: false }, {
      accountId: h.app.ingest.selfId,
      caps: { exportPerHour: 4, exportPerDay: 20 },
      paceMs: 20,
    });
    expect(estimate.threadParents).toBeGreaterThan(0);
    expect(estimate.calls.min - estimate.channels).toBeLessThan(estimate.threadParents * 2);
    expect(estimate.calls.threadListings).toBeGreaterThanOrEqual(estimate.calls.min - estimate.channels);
    expect(estimate.calls.likely).toBeGreaterThan(20);
    expect(estimate.duration.basis).toBe("minimum");
    expect(estimate.duration.minMs).toBe(readDurationMs(estimate.calls.min, estimate.caps));
    expect(estimate.duration.likelyMs).toBeGreaterThanOrEqual(readDurationMs(estimate.calls.likely, estimate.caps));
  });

  it("REGRESSION: pages per channel from what is known (stored messages, a thread's message_count), media, duration at the caps", async () => {
    // a previous export left #long-history's 3,000 messages in the DB: its pages are known now
    const job = await h.app.exporter.create({ scope: "all", servers: "selected", guildIds: [ids.guildSmall], includeDms: false, includeMedia: false, confirm: true });
    await waitUntil(async () => ["done", "failed"].includes((await h.app.exporter.get(job.id)).status), { timeoutMs: 180_000, label: "export done" });
    expect((await h.app.exporter.get(job.id)).status).toBe("done");
    const estimate = await h.app.exporter.estimate({ scope: "all", servers: "all", includeDms: true, includeMedia: true });
    expect(estimate.calls?.likely).toBeGreaterThanOrEqual(60 + estimate.channels); // 3,000 messages at 50 per page for #long-history
    expect(estimate.calls.likely).toBeGreaterThan(estimate.calls.min);
    expect(estimate.messages.known).toBeGreaterThanOrEqual(3000);
    expect(estimate.media.likely).toBeGreaterThanOrEqual(estimate.media.known);
    expect(estimate.duration.likelyMs).toBeGreaterThanOrEqual(estimate.duration.minMs);
    // the export's share of the read caps: 1,000 / h and 8,000 / day minus the live monitor's reserve
    expect(estimate.caps).toMatchObject({ perHour: 900, perDay: 7200 });
    expect(estimate.unknownChannels).toBeGreaterThanOrEqual(0);
    expect(estimate.dms).toBe(fake.world.summary().dmPanel.length);
  }, 240_000);
});
