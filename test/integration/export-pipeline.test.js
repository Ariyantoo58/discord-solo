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
import { mediaPhase, messagesPhase, snapshotPhase, threadsPhase } from "../../src/export/harvest.js";
import { Ingest } from "../../src/monitor/ingest.js";
import { saveAccountIdentity } from "../../src/store/discord-store.js";
import { startFakeDiscord } from "../fake-discord/index.mjs";
import { recreateTestDb } from "./test-db.js";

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

  it("harvests every accessible message exactly once, survives 429s, and builds a complete archive", async () => {
    const reader = nodeReader(fake.origin);
    const jobId = "11111111-1111-4111-8111-111111111111";
    const options = { includeMedia: true, includeDms: true };
    await q("INSERT INTO export_job (id, status, phase, options) VALUES ($1, 'running', 'snapshot', $2)", [jobId, JSON.stringify(options)]);
    const job = { id: jobId, options, started_at: new Date().toISOString() };
    const progress = progressStub();
    const ctx = { reader, progress, accountId: ready.user.id };
    await snapshotPhase(job, ctx);
    await threadsPhase(job, ctx);
    await messagesPhase(job, ctx);
    await mediaPhase(job, ctx);

    // Every channel a default export holds (every accessible server channel + the DMs of the Direct Messages panel;
    // 0.3.0: message / spam requests and closed DMs are not in the panel), by id, with its exact message count.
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
});
