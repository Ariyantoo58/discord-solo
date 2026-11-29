// The export pipeline on the seeded fake world, without a browser: READY from the fake gateway (decoded with our own
// zlib-stream decoder), the harvest phases through a Node-side reader that speaks to the fake REST, the media
// downloader against the fake CDN (SSRF probes included), the ZIP build, then the archive checked against the
// world's own summary. Real Postgres (discord_solo_test).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import yauzl from "yauzl";
import { migrate } from "../../src/db/migrate.js";
import { q } from "../../src/db/pool.js";
import { createGatewayDecoder } from "../../src/engine/gateway-decoder.js";
import { buildApiPath } from "../../src/engine/reader.js";
import { buildArchive } from "../../src/export/build.js";
import { estimateExport, mediaPhase, messagesPhase, pruneVoiceCursors, snapshotPhase, threadsPhase } from "../../src/export/harvest.js";
import { Ingest } from "../../src/monitor/ingest.js";
import { saveAccountIdentity, upsertChannels, upsertMessages } from "../../src/store/discord-store.js";
import { CH } from "../fake-discord/constants.mjs";
import { startFakeDiscord } from "../fake-discord/index.mjs";
import { historyDouble } from "./browser-history-double.js";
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
    for (const c of summary.channels) {
      if (c.type === 4) continue;
      const n = stored.get(c.id) || 0;
      if (!c.exported && n > 0) problems.push(`${c.name || c.id}: not in the export scope but ${n} stored`);
      if (c.exported && n !== c.messageCount) problems.push(`${c.name || c.id} (${c.kind}): ${n} != ${c.messageCount}`);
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
    expect(manifest.counts.messages).toBe(summary.totals.exportedMessages);
    const channels = JSON.parse(fs.readFileSync(path.join(dir, "json/channels.json"), "utf8"));
    expect(channels.filter((channel) => excluded.includes(channel.id))).toEqual([]);
    // R2: the archive's DM list = the Direct Messages panel (lazy DM in; requests, spam, the closed DM out)
    expect(manifest.dms.map((d) => d.id).sort()).toEqual([...summary.dmPanel].sort());
    const longLines = fs.readFileSync(path.join(dir, `json/messages/${summary.ids.chLong}.jsonl`), "utf8").trim().split("\n");
    expect(longLines).toHaveLength(3000);
    const ids = longLines.map((l) => BigInt(JSON.parse(l).id));
    expect(ids.every((v, i) => i === 0 || v > ids[i - 1])).toBe(true);
    // page chunks: the long channel at 500 per page = 6 chunks; every chunk is a JSONP call
    for (let n = 1; n <= 6; n += 1) {
      const text = fs.readFileSync(path.join(dir, `data/c/${summary.ids.chLong}/${n}.js`), "utf8");
      expect(text.startsWith(`window.SOLO_ARCHIVE.page("${summary.ids.chLong}", ${n}, [`)).toBe(true);
    }
    for (const f of ["index.html", "assets/viewer.js", "assets/viewer.css", "data/users.js", "README.txt", "json/relationships.json"]) {
      expect(fs.existsSync(path.join(dir, f)), f).toBe(true);
    }
    fs.rmSync(dir, { recursive: true, force: true });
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
});
