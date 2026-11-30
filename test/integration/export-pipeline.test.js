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
import { ExportRunner, validateOptions } from "../../src/export/runner.js";
import { SERVER_CHANNEL_MESSAGE_LIMIT, SERVER_MESSAGE_TYPES } from "../../src/export/scope.js";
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

  it("exports eligible conversations exactly once, survives 429s, and builds a complete archive", async () => {
    const reader = nodeReader(fake.origin);
    const jobId = "11111111-1111-4111-8111-111111111111";
    const options = { includeMedia: true, includeDms: true };
    await q("INSERT INTO export_job (id, status, phase, options) VALUES ($1, 'running', 'snapshot', $2)", [jobId, JSON.stringify(options)]);
    const job = { id: jobId, options, started_at: new Date().toISOString() };
    const progress = progressStub();
    const ctx = { reader, history: historyDouble(reader.get.bind(reader)), progress, accountId: ready.user.id };
    const voice = fake.world.channels.get(summary.ids.chVoice);
    const estimate = await estimateExport(options, ctx);
    await upsertChannels([
      { id: stageId, type: CH.STAGE, name: "Stage", last_message_id: stageId },
      { id: stageThreadId, type: CH.PUBLIC_THREAD, name: "Stage thread", parent_id: stageId },
    ], { guildId: voice.guildId });
    const excluded = [voice.id, stageId, stageThreadId];
    await snapshotPhase(job, ctx);
    expect((await estimateExport(options, ctx)).channels).toBe(estimate.channels);
    const { rows: voiceCursors } = await q("SELECT channel_id FROM export_cursor WHERE job_id = $1 AND channel_id = ANY($2::bigint[])", [jobId, excluded]);
    expect(voiceCursors).toEqual([]);
    await threadsPhase(job, ctx);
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
    expect(states.find((s) => s.state === "no_access")?.n || 0).toBeGreaterThan(0);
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

  it("archives the newest 50 from an oversized first batch and excludes other local messages", async () => {
    const id = "33333333-3333-4333-8333-333333333333";
    const channelId = summary.ids.dmLong;
    const options = { scope: "latest", includeMedia: false };
    const { world } = fake;
    const messages = world.listMessages(world.channels.get(channelId), { limit: 90 }).map((msg) => world.serializeMessage(msg));
    await upsertMessages(messages.slice(75), "realtime");
    await q("INSERT INTO export_job (id,status,phase,options) VALUES ($1,'running','messages',$2)", [id, options]);
    await q("INSERT INTO export_cursor (job_id,channel_id,ord,state) VALUES ($1,$2,1,'pending')", [id, channelId]);
    const progress = progressStub();
    await messagesPhase({ id, options }, { progress, history: { async collect({ firstBatchOnly, onBatch }) {
      expect(firstBatchOnly).toBe(true);
      await onBatch(messages.slice(0, 75), messages[74].id);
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
});
