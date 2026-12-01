// The export pipeline on the seeded fake world, without a browser: READY from the fake gateway (decoded with our own
// zlib-stream decoder), the harvest phases through a Node-side reader that speaks to the fake REST, the media
// downloader against the fake CDN (SSRF probes included), the ZIP build, then the archive checked against the
// world's own summary. Real Postgres (discord_solo_test).
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import yauzl from "yauzl";
import { migrate } from "../../src/db/migrate.js";
import { q } from "../../src/db/pool.js";
import { createGatewayDecoder } from "../../src/engine/gateway-decoder.js";
import { buildApiPath, ReaderError } from "../../src/engine/reader.js";
import { buildArchive } from "../../src/export/build.js";
import { estimateExport, mediaPhase, messagesPhase, pruneVoiceCursors, snapshotPhase, threadsPhase } from "../../src/export/harvest.js";
import { estimateLocalDurations, estimateMedia } from "../../src/export/media-estimate.js";
import { ExportRunner, validateOptions } from "../../src/export/runner.js";
import { freezeExportMessages, prepareExportMedia, SERVER_CHANNEL_MESSAGE_LIMIT, SERVER_MESSAGE_TYPES } from "../../src/export/scope.js";
import { collectMessageMedia, mediaAbsPath, mediaRelPath, mediaUrlKey, queueMedia } from "../../src/media/media.js";
import { Ingest } from "../../src/monitor/ingest.js";
import { saveAccountIdentity, snowflakeFromTime, upsertChannels, upsertMessages, upsertUsers } from "../../src/store/discord-store.js";
import { CH } from "../fake-discord/constants.mjs";
import { startFakeDiscord } from "../fake-discord/index.mjs";
import { historyDouble } from "./browser-history-double.js";
import { waitUntil } from "./harness.js";
import { recreateTestDb } from "./test-db.js";

const stageId = "700000001";
const stageThreadId = "700000002";

let fake;
let token;
let summary;
let ready;

function nodeReader(origin) {
  return {
    stats: { requests: 0 },
    async get(p, query = {}) {
      const apiPath = buildApiPath(p, query); // the same allowlist as the in-page reader
      this.stats.requests += 1;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const res = await fetch(`${origin}${apiPath}`, { headers: { authorization: token } });
        const data = await res.json().catch(() => null);
        if (res.status === 429) {
          await new Promise((r) => setTimeout(r, (data?.retry_after || 0.2) * 1000));
          continue;
        }
        return { status: res.status, data, discordCode: data?.code ?? null };
      }
      throw new Error("rate limited");
    },
  };
}

async function captureReady(origin) {
  const wsUrl = `${origin.replace("http", "ws")}/gateway/?encoding=json&v=9&compress=zlib-stream`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let ready = null;
    const timer = setTimeout(() => reject(new Error("no READY")), 15_000);
    const decoder = createGatewayDecoder("zlib-stream", {
      onMessage: (m) => {
        if (m.op === 10) ws.send(JSON.stringify({ op: 2, d: { token, capabilities: 30717, properties: {}, compress: false } }));
        // READY, then READY_SUPPLEMENTAL (its lazy DMs): both are what the realtime tap hands the ingest
        if (m.op === 0 && m.t === "READY") ready = m.d;
        if (m.op === 0 && m.t === "READY_SUPPLEMENTAL" && ready) {
          clearTimeout(timer);
          ws.close();
          resolve({ ...ready, _supplemental: m.d });
        }
      },
      onError: reject,
    });
    ws.on("message", (data, isBinary) => isBinary && decoder.write({ opcode: 2, payload: data }));
    ws.on("error", reject);
  });
}

function progressStub() {
  const state = {};
  return { state, set: (p) => Object.assign(state, p), add: (p) => { for (const [k, v] of Object.entries(p)) state[k] = (state[k] || 0) + v; }, flush: async () => {}, stop() {} };
}

async function unzip(file, dir) {
  await new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      zip.readEntry();
      zip.on("entry", (entry) => {
        const target = path.join(dir, entry.fileName);
        if (!target.startsWith(dir + path.sep)) return reject(new Error("zip slip"));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        zip.openReadStream(entry, (e2, stream) => (e2 ? reject(e2) : stream.pipe(fs.createWriteStream(target)).on("close", () => zip.readEntry())));
      });
      zip.on("end", resolve);
    });
  });
}

beforeAll(async () => {
  await recreateTestDb();
  fake = await startFakeDiscord({ port: 18650, seed: 7, options: { captcha: false, rateLimitEvery: 37 } });
  summary = fake.world.summary();
  const login = await fetch(`${fake.origin}/api/v9/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ login: summary.credentials.email, password: summary.credentials.password, undelete: false }),
  });
  token = (await login.json()).token;
  ready = await captureReady(fake.origin);
  await migrate();
  for (const t of ["message", "media", "channel", "guild", "discord_user", "relationship", "export_cursor", "export_job"]) await q(`DELETE FROM ${t}`);
});

afterAll(async () => {
  await q("DELETE FROM export_job").catch(() => {});
  await fake?.close();
});

describe("export pipeline on the seeded world", () => {
  it("READY populates the structure", async () => {
    await saveAccountIdentity({ id: ready.user.id, username: ready.user.username, globalName: ready.user.global_name });
    const ingest = new Ingest({ hub: null });
    await ingest.handle({ t: "READY", d: ready });
    await ingest.handle({ t: "READY_SUPPLEMENTAL", d: ready._supplemental });
    const { rows } = await q("SELECT count(*)::int AS n FROM guild WHERE present");
    expect(rows[0].n).toBe(summary.totals.guilds);
    // READY + READY_SUPPLEMENTAL list every open private channel (0.3.0: the lazy DM comes in the supplemental)
    const { rows: dms } = await q("SELECT count(*)::int AS n FROM channel WHERE kind IN ('dm', 'group_dm')");
    expect(dms[0].n).toBe(summary.totals.privateChannels);
  });

  it("estimates only scoped media, deduplicating URLs and using actual cache files", async () => {
    const channelId = "700000091";
    const guildId = summary.ids.guildSmall;
    await upsertChannels([{ id: channelId, type: CH.TEXT, name: "estimate fixture" }], { guildId });
    const baseTime = Date.parse("2026-11-01T00:00:00Z");
    const attachment = (n, size = 120) => ({ id: String(700010000 + n), filename: `${n}.txt`, size,
      url: `${fake.origin}/attachments/${channelId}/${700010000 + n}/${n}.txt` });
    const known = Array.from({ length: 8 }, (_, i) => attachment(i));
    const blocked = { ...attachment(99), url: "https://example.invalid/blocked.txt" };
    const messages = Array.from({ length: 1002 }, (_, i) => {
      const time = new Date(baseTime - i * 1000);
      const attachments = i === 0 ? known : i === 1 ? [known[0], attachment(8, 10_000_000), blocked]
        : i === 50 ? [attachment(50)] : i === 1000 ? [attachment(1000)] : [];
      return { id: snowflakeFromTime(time), channel_id: channelId, timestamp: time.toISOString(), content: "", attachments };
    });
    const latest = { scope: "latest", includeMedia: true };
    const baseline = await estimateMedia(latest, [], false);
    const uncached = await estimateMedia(latest, [channelId], true);
    // The guild icon is a shared archive asset; use an empty date range on the same channel as the asset baseline.
    const assets = await estimateMedia({ ...latest, scope: "range", from: new Date(baseTime + 1000).toISOString() }, [channelId], false);
    expect(assets.known).toBeGreaterThanOrEqual(baseline.known);
    expect(uncached.known - assets.known).toBe(0);
    await upsertMessages(messages, "realtime");
    const before = await estimateMedia(latest, [channelId], true);
    expect([before.known - assets.known, before.pending - assets.pending, before.skipped - assets.skipped,
      before.knownDownloadBytes - assets.knownDownloadBytes, before.lowerBound]).toEqual([10, 8, 2, 960, true]);
    await queueMedia(known.map((a) => ({ kind: "attachment", url: a.url })));
    const bytes = Buffer.from("estimate fixture cached media");
    const sha = createHash("sha256").update(bytes).digest("hex");
    const stored = mediaAbsPath(sha, "txt");
    fs.mkdirSync(path.dirname(stored), { recursive: true });
    fs.writeFileSync(stored, bytes);
    await q("UPDATE media SET status='done', sha256=$1, ext='txt' WHERE url_key=ANY($2::text[])", [sha, known.map((a) => mediaUrlKey(a.url))]);
    const cached = await estimateMedia(latest, [channelId], false);
    expect([cached.cached - assets.cached, cached.pending - assets.pending, cached.knownArchiveMediaBytes - assets.knownArchiveMediaBytes]).toEqual([8, 0, bytes.length]);
    const capped = await estimateMedia({ scope: "all" }, [channelId], false);
    expect(capped.known - assets.known).toBe(11);
    const narrow = await estimateMedia({ scope: "range", from: messages[0].timestamp, to: messages[0].timestamp }, [channelId], false);
    expect(narrow.known - assets.known).toBe(8);
    expect(await estimateMedia({ includeMedia: false }, [channelId], true)).toMatchObject({ known: 0, cached: 0, pending: 0 });
    await q("DELETE FROM message WHERE channel_id = $1", [channelId]);
    await q("DELETE FROM channel WHERE id = $1", [channelId]);
  });

  it("uses a median only after three comparable uninterrupted ZIP builds", async () => {
    const media = { pending: 0, knownArchiveMediaBytes: 0, lowerBound: false };
    for (const [index, durationMs] of [200, 600, 400].entries()) {
      const id = `11111111-1111-4111-8111-11111111112${index}`;
      expect(await estimateLocalDurations({ includeMedia: false }, media, 50)).toEqual({});
      await q(`INSERT INTO export_job (id, status, phase, options, progress, zip_name, finished_at)
        VALUES ($1, 'done', 'done', '{"includeMedia":false}', $2, 'timing.zip', now())`, [id, {
        counts: { messages: 50 }, archiveMediaBytes: 0, timings: { build: { durationMs } },
      }]);
    }
    expect(await estimateLocalDurations({ includeMedia: false }, media, 50)).toEqual({ buildMs: 400 });
    expect(await estimateLocalDurations({ includeMedia: false }, media, 1000)).toEqual({});
    expect(await estimateLocalDurations({ includeMedia: false }, { ...media, lowerBound: true }, 50)).toEqual({});
    await q("DELETE FROM export_job WHERE zip_name = 'timing.zip'");
  });

  it("exports eligible conversations exactly once, survives 429s, and builds a complete archive", async () => {
    const reader = nodeReader(fake.origin);
    const listingReads = [];
    const get = reader.get.bind(reader);
    reader.get = (route, query) => {
      if (route.includes("/threads/")) listingReads.push([route, query?.archived]);
      return get(route, query);
    };
    const jobId = "11111111-1111-4111-8111-111111111111";
    const options = { includeMedia: true, includeDms: true };
    await q("INSERT INTO export_job (id, status, phase, options) VALUES ($1, 'running', 'snapshot', $2)", [jobId, JSON.stringify(options)]);
    const job = { id: jobId, options, started_at: new Date().toISOString() };
    const progress = progressStub();
    const ctx = { reader, history: historyDouble(reader.get.bind(reader)), progress, accountId: ready.user.id };
    const voice = fake.world.channels.get(summary.ids.chVoice);
    const estimate = await estimateExport(options, ctx);
    const deniedThread = "700000003";
    await upsertChannels([
      { id: stageId, type: CH.STAGE, name: "Stage", last_message_id: stageId },
      { id: stageThreadId, type: CH.PUBLIC_THREAD, name: "Stage thread", parent_id: stageId },
      { id: deniedThread, type: CH.PUBLIC_THREAD, name: "Thread under a hidden channel", parent_id: summary.ids.chNoAccess },
    ], { guildId: voice.guildId });
    const excluded = [voice.id, stageId, stageThreadId, summary.ids.chNoAccess, deniedThread];
    await snapshotPhase(job, ctx);
    expect((await estimateExport(options, ctx)).channels).toBe(estimate.channels);
    expect(estimate.noAccess).toBeGreaterThan(0);
    const { rows: excludedCursors } = await q("SELECT channel_id FROM export_cursor WHERE job_id = $1 AND channel_id = ANY($2::bigint[])", [jobId, excluded]);
    expect(excludedCursors).toEqual([]);
    await threadsPhase(job, ctx);
    expect(listingReads.filter(([route]) => route === `/guilds/${summary.ids.guildSmall}/threads/active`)).toHaveLength(1);
    for (const parentId of [summary.ids.chGeneral, summary.ids.chLong, summary.ids.chDev]) {
      expect(listingReads.filter(([route]) => route === `/channels/${parentId}/threads/search`)).toEqual([
        [`/channels/${parentId}/threads/search`, "true"],
      ]);
    }
    expect(listingReads).toContainEqual([`/channels/${summary.ids.forum}/threads/search`, "false"]);
    await messagesPhase(job, ctx);
    await mediaPhase(job, ctx);

    // Compare each eligible server channel and DM with its exact seeded message count.
    const { rows } = await q("SELECT channel_id::text AS id, count(*)::int AS n FROM message GROUP BY channel_id");
    const stored = new Map(rows.map((r) => [r.id, r.n]));
    const problems = [];
    let expectedTotal = 0;
    for (const c of summary.channels) {
      if (c.type === 4) continue;
      const n = stored.get(c.id) || 0;
      if (!c.exported && n > 0) problems.push(`${c.name || c.id}: not in the export scope but ${n} stored`);
      if (c.exported) {
        const expected = c.kind === "guild" && SERVER_MESSAGE_TYPES.includes(c.type) ? Math.min(c.messageCount, SERVER_CHANNEL_MESSAGE_LIMIT) : c.messageCount;
        expectedTotal += expected;
        if (n !== expected) problems.push(`${c.name || c.id} (${c.kind}): ${n} != ${expected}`);
      }
    }
    expect(problems).toEqual([]);
    const { rows: states } = await q("SELECT state, count(*)::int AS n FROM export_cursor WHERE job_id = $1 GROUP BY state", [jobId]);
    expect(states.filter((s) => ["pending", "running", "error"].includes(s.state))).toEqual([]);

    const { rows: media } = await q("SELECT status, count(*)::int AS n FROM media GROUP BY status");
    const byStatus = Object.fromEntries(media.map((m) => [m.status, m.n]));
    expect(byStatus.done).toBeGreaterThan(5);
    expect(byStatus.blocked).toBeGreaterThan(0); // evil.example, 169.254.169.254, our own port
    expect(byStatus.too_large).toBeGreaterThan(0); // the 80 MB attachment + the lying stream

    const built = await buildArchive(job, { progress, signal: null });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "solo-archive-"));
    await unzip(built.zipPath, dir);
    const win = {};
    new Function("window", fs.readFileSync(path.join(dir, "data/manifest.js"), "utf8"))(win);
    const manifest = win.SOLO_ARCHIVE.manifest;
    expect(manifest.format).toBe("discord-solo-archive/1");
    expect(manifest.counts.messages).toBe(expectedTotal);
    const channels = JSON.parse(fs.readFileSync(path.join(dir, "json/channels.json"), "utf8"));
    expect(channels.filter((channel) => excluded.includes(channel.id))).toEqual([]);
    // R2: the archive's DM list = the Direct Messages panel (lazy DM in; requests, spam, the closed DM out)
    expect(manifest.dms.map((d) => d.id).sort()).toEqual([...summary.dmPanel].sort());
    const longLines = fs.readFileSync(path.join(dir, `json/messages/${summary.ids.chLong}.jsonl`), "utf8").trim().split("\n");
    expect(longLines).toHaveLength(SERVER_CHANNEL_MESSAGE_LIMIT);
    const ids = longLines.map((l) => BigInt(JSON.parse(l).id));
    expect(ids.every((v, i) => i === 0 || v > ids[i - 1])).toBe(true);
    const newest = fake.world.listMessages(fake.world.channels.get(summary.ids.chLong), { limit: SERVER_CHANNEL_MESSAGE_LIMIT });
    expect(ids.map(String)).toEqual(newest.reverse().map((message) => message.id));
    expect(channels.find((c) => c.id === summary.ids.chLong)).toMatchObject({ historyStop: "limit" });
    for (let n = 1; n <= Math.ceil(SERVER_CHANNEL_MESSAGE_LIMIT / manifest.pageSize); n += 1) {
      const text = fs.readFileSync(path.join(dir, `data/c/${summary.ids.chLong}/${n}.js`), "utf8");
      expect(text.startsWith(`window.SOLO_ARCHIVE.page("${summary.ids.chLong}", ${n}, [`)).toBe(true);
    }
    for (const f of ["index.html", "assets/viewer.js", "assets/viewer.css", "data/users.js", "README.txt", "json/relationships.json"]) {
      expect(fs.existsSync(path.join(dir, f)), f).toBe(true);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("omits denied channels, their threads, and cached content from a resumed archive", async () => {
    const id = "88888888-8888-4888-8888-888888888888";
    const guildId = summary.ids.guildSmall;
    const [hiddenCategory, visibleCategory, denied, child, visible, user] = ["700000021", "700000022", "700000023", "700000024", "700000025", "700000026"];
    const job = { id, options: { scope: "all", includeMedia: true } };
    await upsertChannels([
      { id: hiddenCategory, type: CH.CATEGORY, name: "Hidden category" },
      { id: visibleCategory, type: CH.CATEGORY, name: "Visible category" },
      { id: denied, type: CH.TEXT, name: "Denied channel", parent_id: hiddenCategory },
      { id: child, type: CH.PUBLIC_THREAD, name: "Denied child", parent_id: denied },
      { id: visible, type: CH.TEXT, name: "__hidden__", parent_id: visibleCategory },
    ], { guildId });
    await q("INSERT INTO export_job (id,status,phase,options) VALUES ($1,'running','messages',$2)", [id, job.options]);
    await q(
      `INSERT INTO export_cursor (job_id,channel_id,ord,state)
       SELECT $1, entry.id, entry.ord, 'pending' FROM unnest($2::bigint[]) WITH ORDINALITY AS entry(id,ord)`, [id, [child, denied, visible]]
    );
    const author = { id: user, username: "denied-only-author" };
    await upsertUsers([author]);
    const url = `${fake.origin}/attachments/${child}/700000027/hidden-media.png`;
    await upsertMessages([child, denied, visible].map((channelId, i) => ({
      id: String(700000030 + i), channel_id: channelId, author: channelId === visible ? ready.user : author,
      timestamp: new Date().toISOString(), content: `Cached message ${i}`,
      ...(channelId === child ? { attachments: [{ id: "700000027", filename: "hidden-media.png", url }] } : {}),
    })), "export", { guildId });
    await freezeExportMessages(job);
    await prepareExportMedia(job);
    const mediaKeys = async () => (await q("SELECT url_key FROM export_job_media WHERE job_id = $1", [id])).rows.map((row) => row.url_key);
    expect(await mediaKeys()).toContain(mediaUrlKey(url));

    const reads = [];
    const progress = progressStub();
    await messagesPhase(job, { progress, history: { async collect({ channelId }) {
      reads.push(channelId);
      return channelId === denied ? "no_access" : "done";
    } } });
    expect(reads).toEqual([denied, visible]);
    const built = await buildArchive(job, { progress });
    expect(built.counts).toMatchObject({ channels: 1, threads: 0, messages: 1 });
    expect(await mediaKeys()).not.toContain(mediaUrlKey(url));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "solo-denied-"));
    await unzip(built.zipPath, dir);
    const win = {};
    new Function("window", fs.readFileSync(path.join(dir, "data/manifest.js"), "utf8"))(win);
    expect(win.SOLO_ARCHIVE.manifest.guilds[0].categories.map((category) => category.id)).toEqual([visibleCategory]);
    expect(win.SOLO_ARCHIVE.manifest.guilds[0].channels.map((channel) => channel.id)).toEqual([visible]);
    const channels = JSON.parse(fs.readFileSync(path.join(dir, "json/channels.json"), "utf8"));
    expect(channels.map((channel) => channel.id)).toEqual([visible]);
    expect(fs.readdirSync(path.join(dir, "json/messages"))).toEqual([`${visible}.jsonl`]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "json/users.json"), "utf8")).map((entry) => entry.id)).not.toContain(user);

    await q("UPDATE export_cursor SET state = 'error' WHERE job_id = $1 AND channel_id = $2", [id, child]);
    await q("UPDATE export_job SET status = 'done', phase = 'done', zip_name = $2 WHERE id = $1", [id, built.zipName]);
    const runner = new ExportRunner({ session: { reader: {} }, hub: { broadcast() {} } });
    expect(await runner.resume(id)).toBe(false);
  });

  it("falls back to per-channel active discovery when the server list is incomplete", async () => {
    const id = "99999999-9999-4999-8999-999999999999";
    const guildId = summary.ids.guildSmall;
    const parents = ["700000011", "700000012"];
    await upsertChannels(parents.map((parentId) => ({ id: parentId, type: CH.TEXT, name: "Active thread fallback" })), { guildId });
    await q("INSERT INTO export_job (id,status,phase,options) VALUES ($1,'running','threads',$2)", [id, { scope: "all" }]);
    await q(
      `INSERT INTO export_cursor (job_id,channel_id,ord,state,archived_threads_state)
       SELECT $1, parent.id, parent.ord, 'done', 'done' FROM unnest($2::bigint[]) WITH ORDINALITY AS parent(id,ord)`, [id, parents]
    );
    const reads = [];
    const reader = { async get(route, query, { budget }) {
      expect(budget).toBe("export");
      reads.push(route);
      if (route === `/guilds/${guildId}/threads/active`) return { status: 200, data: { threads: [], has_more: true } };
      expect(query.archived).toBe("false");
      const parentId = route.split("/")[2];
      return { status: 200, data: { threads: [{ id: String(BigInt(parentId) + 100n), parent_id: parentId, type: CH.PUBLIC_THREAD }], has_more: false } };
    } };
    const progress = progressStub();
    await threadsPhase({ id, options: { scope: "all" } }, { reader, progress });
    expect(reads).toEqual([`/guilds/${guildId}/threads/active`, ...parents.map((parentId) => `/channels/${parentId}/threads/search`)]);
    expect(progress.state).toMatchObject({ channelsTotal: 4, threadParentsDone: 2, threadDiscovery: { done: 4, failed: 0 } });
  });

  it("accepts an oversized legacy checkpoint and saves a stalled server channel after one attempt", async () => {
    const id = "66666666-6666-4666-8666-666666666666";
    const busy = summary.ids.chLong;
    const stalled = summary.ids.chGeneral;
    const options = { scope: "all", includeMedia: false };
    const busyThread = fake.world.channels.get(busy);
    const legacyMessages = fake.world.listMessages(busyThread, { limit: 1184 }).map((msg) => fake.world.serializeMessage(msg));
    await upsertMessages(legacyMessages, "export", { guildId: busyThread.guildId });
    await q("INSERT INTO export_job (id,status,phase,options) VALUES ($1,'running','messages',$2)", [id, options]);
    await q(
      `INSERT INTO export_cursor (job_id,channel_id,ord,state,oldest_seen_id,fetched) VALUES
       ($1,$2,1,'running',$4,$5), ($1,$3,2,'pending',NULL,0)`,
      [id, busy, stalled, legacyMessages.at(-1).id, legacyMessages.length]
    );
    const calls = [];
    const progress = progressStub();
    const history = { async collect({ channelId, onBatch, scrollAttempts }) {
      calls.push({ channelId, scrollAttempts });
      const message = fake.world.serializeMessage(fake.world.listMessages(fake.world.channels.get(channelId), { limit: 1 })[0]);
      await onBatch([message], message.id);
      throw new ReaderError("history_timeout");
    } };
    await messagesPhase({ id, options }, { progress, history });
    expect(calls).toEqual([{ channelId: stalled, scrollAttempts: 1 }]);
    expect(progress.state).toMatchObject({ channelsDone: 2, limitedChannels: 1, partialChannels: 1, incompleteChannels: 0 });
    const built = await buildArchive({ id, options }, { progress });
    expect(built.counts).toMatchObject({ limitedChannels: 1, partialChannels: 1 });
    const selected = await q("SELECT count(*)::int AS n FROM export_job_message WHERE job_id = $1 AND channel_id = $2", [id, busy]);
    expect(selected.rows[0].n).toBe(SERVER_CHANNEL_MESSAGE_LIMIT);
    const stillCached = await q("SELECT count(*)::int AS n FROM message WHERE channel_id = $1", [busy]);
    expect(stillCached.rows[0].n).toBe(legacyMessages.length);
  });

  it("continues an older export without treating its forward cursor as browser coverage", async () => {
    const id = "22222222-2222-4222-8222-222222222222";
    const options = { includeMedia: false };
    const pending = summary.ids.dmLong;
    const done = summary.ids.chLong;
    const page = fake.world.listMessages(fake.world.channels.get(pending), { limit: 3 }).map((msg) => fake.world.serializeMessage(msg));
    const voice = fake.world.channels.get(summary.ids.chVoice);
    const voiceMessage = fake.world.serializeMessage(fake.world.listMessages(voice, { limit: 1 })[0]);
    await upsertMessages([voiceMessage], "export", { guildId: voice.guildId });
    await q("INSERT INTO export_job (id, status, phase, options) VALUES ($1, 'running', 'messages', $2)", [id, options]);
    await q(
      `INSERT INTO export_cursor (job_id, channel_id, ord, state, last_id, fetched) VALUES
       ($1, $2, 1, 'running', $4, 120), ($1, $3, 2, 'done', $4, 3000),
       ($1, $5, 3, 'done', $6, 1), ($1, $7, 4, 'no_access', NULL, 0), ($1, $8, 5, 'pending', NULL, 0)`,
      [id, pending, done, page.at(-1).id, voice.id, voiceMessage.id, stageId, stageThreadId],
    );
    const progress = progressStub();
    await pruneVoiceCursors({ id, phase: "messages" }, progress);
    expect(progress.state).toMatchObject({ channelsTotal: 2, channelsDone: 1, messages: 3000 });
    const storedVoiceMessage = await q("SELECT id FROM message WHERE id = $1", [voiceMessage.id]);
    expect(storedVoiceMessage.rowCount).toBe(1);
    await messagesPhase({ id, options }, { progress, history: { async collect({ channelId, checkpoint, onBatch }) {
      expect(channelId).toBe(pending);
      expect(checkpoint).toBeNull();
      await onBatch(page, page.at(-1).id);
      return "done";
    } } });
    const { rows: [cursor] } = await q("SELECT oldest_seen_id::text, fetched FROM export_cursor WHERE job_id = $1 AND channel_id = $2", [id, pending]);
    expect(cursor).toEqual({ oldest_seen_id: page.at(-1).id, fetched: page.length });
    expect(progress.state).toMatchObject({ channelsDone: 2, messages: 3003 });
  });

  it("resumes after 10 captured messages, caps an oversized page, and archives exactly the newest 50", async () => {
    const id = "33333333-3333-4333-8333-333333333333";
    const channelId = summary.ids.dmLong;
    const options = { scope: "latest", includeMedia: false };
    const { world } = fake;
    const messages = world.listMessages(world.channels.get(channelId), { limit: 90 }).map((msg) => world.serializeMessage(msg));
    const checkpoint = messages[9].id;
    await upsertMessages([...messages.slice(0, 10), ...messages.slice(75)], "realtime");
    await q("INSERT INTO export_job (id,status,phase,options) VALUES ($1,'running','messages',$2)", [id, options]);
    await q(`INSERT INTO export_cursor (job_id,channel_id,ord,state,oldest_seen_id,fetched,message_ids)
      VALUES ($1,$2,1,'running',$3,10,$4)`, [id, channelId, checkpoint, messages.slice(0, 10).map((message) => message.id)]);
    const progress = progressStub();
    await messagesPhase({ id, options }, { progress, history: { async collect({ checkpoint: saved, messageLimit, onBatch }) {
      expect(saved).toBe(checkpoint);
      expect(messageLimit).toBe(40);
      expect(await onBatch(messages.slice(9, 75), messages[74].id)).toBe(false);
      return "done";
    } } });
    const built = await buildArchive({ id, options }, { progress });
    expect(built.counts.messages).toBe(50);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "solo-first-batch-"));
    await unzip(built.zipPath, dir);
    const lines = fs.readFileSync(path.join(dir, `json/messages/${channelId}.jsonl`), "utf8").trim().split("\n");
    expect(lines.map((line) => JSON.parse(line).id)).toEqual(messages.slice(0, 50).reverse().map(({ id: messageId }) => messageId));
    expect(JSON.parse(fs.readFileSync(path.join(dir, "json/export.json"), "utf8")).options).toMatchObject({ scope: "latest", messageLimit: 50 });
  });

  it("archives partial results, resumes an incomplete archived listing, and skips verified old thread history", async () => {
    // The phase-level tests above insert rows directly and never run the job scheduler.
    await q("DELETE FROM export_job WHERE status = 'running'");
    const id = "44444444-4444-4444-8444-444444444444";
    const now = Date.now();
    const options = validateOptions({ scope: "recent", days: 7, includeMedia: false }, { now });
    const old = BigInt(snowflakeFromTime(now - 8 * 86400000));
    const parent = String(old + 1n);
    const guildId = summary.ids.guildSmall;
    await saveAccountIdentity({ id: ready.user.id, username: ready.user.username, globalName: ready.user.global_name });
    const threads = Array.from({ length: 51 }, (_, i) => ({
      id: String(old + 2n + BigInt(i)), parent_id: parent, type: CH.PUBLIC_THREAD, name: `Old ${i}`,
      last_message_id: String(old + 1000n + BigInt(i)), thread_metadata: { archived: true },
    }));
    const revived = { ...threads[50], last_message_id: snowflakeFromTime(options.from) };
    const uncertain = { ...threads[49], last_message_id: null };
    const unseen = { ...revived, id: String(old + 100n), name: "Recovered archived thread", last_message_id: String(BigInt(revived.last_message_id) + 1n) };
    await upsertChannels([{ id: parent, type: CH.TEXT, name: "Thread regression" }, ...threads], { guildId });
    await q("INSERT INTO export_job (id,status,phase,options) VALUES ($1,'queued','threads',$2)", [id, options]);
    for (const [ord, channel] of [parent, ...threads.map((t) => t.id)].entries()) {
      await q("INSERT INTO export_cursor (job_id,channel_id,ord,state) VALUES ($1,$2,$3,$4)", [id, channel, ord, ord ? "pending" : "done"]);
    }
    const listings = [];
    const histories = [];
    let failArchived = true;
    const reader = { stats: {}, async get(_path, { archived, offset }) {
      listings.push([archived, offset]);
      if (archived === "false") return { status: 200, data: { threads: [], has_more: false } };
      if (failArchived && offset === 50) return { status: 400, data: { code: 50035 } };
      const all = [...threads.slice(0, 49), uncertain, revived, unseen];
      return { status: 200, data: { threads: all.slice(offset, offset + 25), has_more: offset + 25 < all.length } };
    } };
    const history = { async collect({ channelId, onBatch }) {
      histories.push(channelId);
      const source = [revived, unseen].find((thread) => thread.id === channelId);
      if (source) {
        const payload = { id: source.last_message_id, channel_id: channelId, author: ready.user, timestamp: options.from, content: "Found at lower bound" };
        await onBatch([payload], payload.id);
      }
      return "done";
    }, async close() {} };
    const runner = new ExportRunner({ session: { reader, state: "connected" }, hub: { broadcast() {} }, history });
    try {
      await runner._run(id);
      const partial = await runner.get(id);
      expect(partial).toMatchObject({ status: "done", error: null, progress: { counts: { messages: 1, failedThreadLists: 1 } } });
      expect(partial.zip_name).toMatch(/-parsial\.zip$/);
      expect(runner.zipPathFor(partial)).toBeTruthy();
      expect(histories).toEqual([uncertain.id, revived.id]);
      failArchived = false;
      expect(await runner.resume(id)).toBe(true);
      const done = await waitUntil(async () => {
        const job = await runner.get(id);
        return job.status === "done" && job.progress.counts?.failedThreadLists === 0 ? job : null;
      }, { label: "resumed thread listing" });
      expect(listings).toEqual([["false", 0], ["true", 0], ["true", 25], ["true", 50], ["true", 0], ["true", 25], ["true", 50]]);
      expect(histories).toEqual([uncertain.id, revived.id, unseen.id]);
      expect(done.progress).toMatchObject({ counts: { messages: 2, failedThreadLists: 0 }, threadDiscovery: { done: 2, failed: 0 } });
      expect(await runner.resume(id)).toBe(false);
      await waitUntil(() => !runner.zipPathFor(partial), { label: "replaced partial ZIP removed" });
      expect(runner.zipPathFor(done)).toBeTruthy();
      expect(await runner.remove(id)).toBe(true);
      expect(runner.zipPathFor(done)).toBeNull();
    } finally {
      await runner.shutdown();
    }
  });

  it("freezes the archive, excludes old profiles and cached files, and resumes a shared URL refresh", async () => {
    const id = "55555555-5555-4555-8555-555555555555";
    const channelId = summary.ids.dmLong;
    const { world } = fake;
    const oldFile = { filename: "old-scope.txt", text: "cached content outside export scope" };
    const old = world.serializeMessage(world.createMessage({ channelId, attachments: [oldFile] }));
    const inFiles = ["refresh-a", "refresh-b"].map((name) => ({ filename: `${name}.txt`, text: `${name} for the scoped export` }));
    const current = world.serializeMessage(world.createMessage({ channelId, attachments: inFiles }));
    const now = Date.now() + 1;
    const options = validateOptions({ scope: "recent", days: 7 }, { now });
    old.timestamp = new Date(Date.parse(options.from) - 1).toISOString();
    old.id = snowflakeFromTime(old.timestamp);
    old.author = { id: "9931221", username: "outside-only-author" };
    await upsertUsers([old.author, current.author]);
    const expired = { ...current, attachments: current.attachments.map((attachment) => {
      const url = new URL(attachment.url);
      url.searchParams.set("ex", "1");
      return { ...attachment, url: url.href, proxy_url: url.href };
    }) };
    const at = (time) => ({ ...current, id: snowflakeFromTime(time), timestamp: new Date(time).toISOString(), attachments: [] });
    const onEnd = at(now);
    await upsertMessages([old, expired, onEnd, at(now + 1)], "export");
    await queueMedia([old, expired].flatMap((message) => collectMessageMedia(message)));
    const oldHash = createHash("sha256").update(oldFile.text).digest("hex");
    const oldPath = mediaAbsPath(oldHash, "txt");
    fs.mkdirSync(path.dirname(oldPath), { recursive: true });
    fs.writeFileSync(oldPath, oldFile.text);
    const missingHash = "01".repeat(32);
    const inKeys = current.attachments.map((a) => mediaUrlKey(a.url));
    await q("UPDATE media SET status='done', sha256=$2, ext='txt' WHERE url_key=$1", [mediaUrlKey(old.attachments[0].url), oldHash]);
    await q("UPDATE media SET status='done', sha256=$2, ext='txt' WHERE url_key=$1", [inKeys[0], missingHash]);
    expect(fs.existsSync(mediaAbsPath(missingHash, "txt"))).toBe(false);
    await q("INSERT INTO export_job (id,status,phase,options) VALUES ($1,'queued','media',$2)", [id, options]);
    await q("INSERT INTO export_cursor (job_id,channel_id,ord,state) VALUES ($1,$2,1,'done')", [id, channelId]);
    let reads = 0;
    let limited = true;
    const reader = { stats: {}, async get(_path, { around }) {
      expect(around).toBe(current.id);
      reads += 1;
      if (limited) throw new ReaderError("read_budget", { detail: new Date(now + 60000).toISOString() });
      const fresh = world.serializeMessage(world.findMessage(channelId, around));
      return { status: 200, data: [fresh] };
    } };
    const runner = new ExportRunner({ session: { reader, state: "connected" }, hub: { broadcast() {} }, history: {} });
    try {
      await runner._run(id);
      expect(await runner.get(id)).toMatchObject({ status: "queued", progress: { pausedFor: "read_budget", retryAt: expect.any(String) } });
      expect(reads).toBe(1);
      const pending = await q("SELECT status FROM media WHERE url_key = ANY($1::text[]) ORDER BY url_key", [inKeys]);
      expect(pending.rows).toEqual([{ status: "pending" }, { status: "pending" }]);
      await upsertMessages([at(Date.parse(options.from))], "realtime");
      limited = false;
      await q("UPDATE export_job SET progress=progress-'retryAt' WHERE id=$1", [id]);
      runner.kick();
      const done = await waitUntil(async () => {
        const job = await runner.get(id);
        return job.status === "done" && job.progress.counts ? job : null;
      }, { label: "resumed media" });
      expect(reads).toBe(2);
      expect(done.progress.counts.messages).toBe(2);
      const extracted = fs.mkdtempSync(path.join(os.tmpdir(), "solo-scoped-"));
      await unzip(runner.zipPathFor(done), extracted);
      const archived = fs.readFileSync(path.join(extracted, `json/messages/${channelId}.jsonl`), "utf8").trim().split("\n").map(JSON.parse);
      expect(archived.map(({ id: messageId }) => messageId)).toEqual([current.id, onEnd.id]);
      expect(JSON.parse(fs.readFileSync(path.join(extracted, "json/export.json"), "utf8")).options.to).toBe(options.historyUntil);
      expect(JSON.parse(fs.readFileSync(path.join(extracted, "json/users.json"), "utf8")).some((u) => u.id === old.author.id)).toBe(false);
      expect(fs.existsSync(path.join(extracted, "media", mediaRelPath(oldHash, "txt")))).toBe(false);
      for (const file of inFiles) {
        const digest = createHash("sha256").update(file.text).digest("hex");
        expect(fs.readFileSync(path.join(extracted, "media", mediaRelPath(digest, "txt")), "utf8")).toBe(file.text);
      }
    } finally {
      await runner.shutdown();
    }
  });

  it("continues unclaimed media after a restart and preserves the previous ZIP on build failure and cancellation", async () => {
    const id = "55555555-5555-4555-8555-555555555559";
    const channelId = summary.ids.dmLong;
    const options = { scope: "latest", includeMedia: true };
    const source = fake.world.serializeMessage(fake.world.createMessage({ channelId, content: "media retry checkpoint" }));
    const names = ["claimed", "queued"];
    const attachments = names.map((name, index) => ({ id: String(700100001 + index), filename: `${name}.txt`, size: 25,
      url: `${fake.origin}/external/restart-retry/${name}.txt` }));
    const raw = { ...source, attachments };
    await upsertMessages([raw], "export");
    await queueMedia(collectMessageMedia(raw, { includeAvatars: false }));
    const keys = attachments.map((a) => mediaUrlKey(a.url));
    await q("UPDATE media SET status='failed', error='timeout', attempts=1 WHERE url_key=ANY($1::text[])", [keys]);
    await q("INSERT INTO export_job (id,status,phase,options) VALUES ($1,'queued','build',$2)", [id, options]);
    await q(`INSERT INTO export_cursor (job_id,channel_id,ord,state,fetched,message_ids)
      VALUES ($1,$2,1,'done',1,$3)`, [id, channelId, [raw.id]]);
    const reader = { stats: {}, get() { throw new Error("media retries must never read Discord history"); } };
    const runner = new ExportRunner({ session: { reader, state: "stopped" }, hub: { broadcast() {} }, history: {} });
    const originalCdn = fake.world.cdn.handle;
    const held = new Map();
    let partialPath;
    try {
      await runner._run(id);
      const original = await runner.get(id);
      const previous = runner.zipPathFor(original);
      expect(original.status).toBe("done");
      const oldZip = fs.readFileSync(previous);
      partialPath = path.join(path.dirname(previous), `${id}.zip.partial`);
      fake.world.cdn.handle = (req, res, url) => {
        if (!url.pathname.startsWith("/external/restart-retry/")) return originalCdn(req, res, url);
        held.set(path.basename(url.pathname, ".txt"), res);
        return true;
      };
      await q("UPDATE export_job SET status='running', phase='media', progress=progress || '{\"mediaRetry\":true}' WHERE id=$1", [id]);
      await q("UPDATE export_job_media SET retry_state='claimed' WHERE job_id=$1 AND url_key=$2", [id, keys[0]]);
      await q("UPDATE media SET attempts=2 WHERE url_key=$1", [keys[0]]);
      await q("UPDATE export_job_media SET retry_state='queued' WHERE job_id=$1 AND url_key=$2", [id, keys[1]]);
      await runner.resumeOnBoot();
      await waitUntil(() => held.has("queued"), { label: "unstarted CDN attempt after restart" });
      expect(held.has("claimed")).toBe(false);
      expect(fs.readFileSync(runner.zipPathFor(await runner.get(id)))).toEqual(oldZip);
      fs.mkdirSync(partialPath);
      held.get("queued").end("completed after restart");
      const failed = await waitUntil(async () => {
        const job = await runner.get(id);
        return job.status === "failed" && job;
      }, { label: "simulated ZIP output error" });
      expect(failed).toMatchObject({ zip_sha256: original.zip_sha256, progress: { mediaRetry: true, counts: original.progress.counts } });
      fs.rmdirSync(partialPath);
      expect(await runner.resume(id, "media")).toBe(true);
      const recovered = await waitUntil(async () => {
        const job = await runner.get(id);
        return job.status === "done" && job.progress.mediaRetryResult === "updated" && job;
      }, { label: "rebuild from recovered cache" });
      expect(recovered.progress.counts.mediaSkipped).toBe(original.progress.counts.mediaSkipped - 1);
      expect(await runner.resume(id, "media")).toBe(true);
      await waitUntil(() => held.has("claimed"), { label: "the next manual attempt" });
      expect(await runner.cancel(id)).toBe(true);
      const cancelled = await waitUntil(async () => {
        const job = await runner.get(id);
        return job.status === "cancelled" && job;
      }, { label: "cancelled media retry" });
      expect(cancelled).toMatchObject({ zip_sha256: recovered.zip_sha256, progress: { media: { pending: 0 } } });
      expect(runner.zipPathFor(cancelled)).toBeTruthy();
      const ledger = await q(`SELECT m.attempts, m.status, r.retry_state FROM export_job_media r JOIN media m USING(url_key)
        WHERE r.job_id=$1 AND r.url_key=ANY($2::text[]) ORDER BY r.url_key`, [id, keys]);
      expect(ledger.rows).toEqual([
        { attempts: 3, status: "failed", retry_state: null }, { attempts: 2, status: "done", retry_state: null },
      ]);
    } finally {
      await runner.shutdown();
      fake.world.cdn.handle = originalCdn;
      for (const response of held.values()) response.destroy();
      if (partialPath && fs.statSync(partialPath, { throwIfNoEntry: false })?.isDirectory()) fs.rmdirSync(partialPath);
    }
  });
});
