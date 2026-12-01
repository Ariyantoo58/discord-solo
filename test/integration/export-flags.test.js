// B6 (FIXLIST-2026-11-24): the export defaults to a small scope, and stops AT ONCE (resumable) when Discord flags the
// account. Real Postgres (discord_solo_test) + the fake Discord REST, read through the REAL DiscordReader (its
// in-page fetch is shimmed to a Node fetch to the fake) by the REAL ExportRunner. Every case fails on 2b3d52f.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { migrate } from "../../src/db/migrate.js";
import { q } from "../../src/db/pool.js";
import { createGatewayDecoder } from "../../src/engine/gateway-decoder.js";
import { DiscordReader } from "../../src/engine/reader.js";
import { ExportRunner } from "../../src/export/runner.js";
import { SERVER_CHANNEL_MESSAGE_LIMIT, SERVER_MESSAGE_TYPES } from "../../src/export/scope.js";
import { Ingest } from "../../src/monitor/ingest.js";
import { saveAccountIdentity } from "../../src/store/discord-store.js";
import { startFakeDiscord } from "../fake-discord/index.mjs";
import { historyDouble } from "./browser-history-double.js";
import { recreateTestDb } from "./test-db.js";

let fake;
let token;
let summary;
let reader;
let runner;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** What the reader's page.evaluate(fetch) returns, done from Node (same URL, headers, answer shape). */
const nodePage = {
  isClosed: () => false,
  async evaluate(_fn, { url, headers }) {
    const res = await fetch(url, { headers });
    const text = await res.text();
    const pick = {};
    for (const name of ["retry-after", "x-ratelimit-remaining", "x-ratelimit-reset-after", "x-ratelimit-scope", "x-ratelimit-global", "content-type"]) {
      const v = res.headers.get(name);
      if (v !== null) pick[name] = v;
    }
    return { status: res.status, text, headers: pick };
  },
};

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

async function waitJob(id, statuses, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await runner.get(id);
    if (statuses.includes(job.status) && !(runner.current && runner.current.id === id)) return job;
    if (Date.now() > deadline) throw new Error(`job ${id} still ${job.status} / ${job.phase}`);
    await sleep(100);
  }
}

const requests = () => fake.control.requests({ since: 0 });
const discordReads = (since) =>
  requests().filter((r) => r.ts >= since && r.kind === "api" && /\/channels\/\d+\/(messages|threads\/search)$/.test(r.path));

beforeAll(async () => {
  await recreateTestDb();
  fake = await startFakeDiscord({ port: 18650, seed: 11, options: { captcha: false } });
  summary = fake.world.summary();
  const login = await fetch(`${fake.origin}/api/v9/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ login: summary.credentials.email, password: summary.credentials.password, undelete: false }),
  });
  token = (await login.json()).token;
  const ready = await captureReady(fake.origin);
  await migrate();
  for (const t of ["message", "media", "channel", "guild", "discord_user", "relationship", "export_cursor", "export_job", "setting"]) await q(`DELETE FROM ${t}`);
  await saveAccountIdentity({ id: ready.user.id, username: ready.user.username, globalName: ready.user.global_name });
  const ingest = new Ingest({ hub: null });
  await ingest.handle({ t: "READY", d: ready });
  await ingest.handle({ t: "READY_SUPPLEMENTAL", d: ready._supplemental });
  reader = new DiscordReader({
    getPage: async () => nodePage,
    getToken: () => token,
    getClientHeaders: () => ({ "x-super-properties": "e30=" }),
    origin: fake.origin,
    pacing: { minIntervalMs: 0, jitterMs: 0, pauseEvery: 0, pauseMinMs: 0, pauseMaxMs: 0, timeoutMs: 20_000, maxRetries: 5, maxConsecutive403: 5 },
  });
  const history = historyDouble((path, query, signal) => {
    const apiPath = `/api/v9${path}`;
    const url = `${fake.origin}${apiPath}?${new URLSearchParams(query)}`;
    return reader.browserHistoryRequest(apiPath, () => nodePage.evaluate(null, { url, headers: { authorization: token } }), { signal });
  });
  runner = new ExportRunner({ session: { reader, state: "connected" }, history, hub: { broadcast() {} } });
});

afterAll(async () => {
  await q("DELETE FROM export_job").catch(() => {});
  await fake?.close();
});

const fullOptions = { scope: "all", servers: "all", includeDms: true, includeMedia: false, confirm: true };

describe("B6: safe defaults", () => {
  it("reads up to the newest 50 per DM by default and skips server channels", async () => {
    const since = Date.now();
    const job = await runner.create({});
    const done = await waitJob(job.id, ["done", "failed"], 240_000); // (on 2b3d52f this is a full export of everything)
    expect(job.options).toMatchObject({ scope: "latest", servers: "none" });
    expect(done.status).toBe("done");
    const { rows } = await q(
      "SELECT c.kind, count(*)::int AS n FROM export_cursor ec JOIN channel c ON c.id = ec.channel_id WHERE ec.job_id = $1 GROUP BY c.kind",
      [job.id]
    );
    expect(rows.every((r) => r.kind === "dm" || r.kind === "group_dm")).toBe(true);
    const guildChannelIds = new Set(summary.channels.filter((c) => c.guildId).map((c) => c.id));
    const touched = discordReads(since).filter((r) => guildChannelIds.has(r.path.split("/")[2]));
    expect(touched).toEqual([]);
    const dmReads = discordReads(since).filter((read) => read.status === 200);
    expect(dmReads.every(({ query }) => query.after === undefined && query.around === undefined)).toBe(true);
    const initialReads = dmReads.filter(({ query }) => !query.before);
    expect(new Set(initialReads.map(({ path }) => path)).size).toBe(initialReads.length);
    const { rows: captured } = await q("SELECT channel_id::text AS id, fetched FROM export_cursor WHERE job_id = $1", [job.id]);
    for (const { id, fetched } of captured) {
      expect(fetched).toBe(fake.world.listMessages(fake.world.channels.get(id), { limit: 50 }).length);
    }
  });

  it("full history of every server is refused without confirm; with it, the estimate is attached", async () => {
    await expect(runner.create({ scope: "all", servers: "all" })).rejects.toMatchObject({ code: "confirm_required" });
    const estimate = await runner.estimate({ scope: "all", servers: "all" });
    expect(estimate.channels).toBeGreaterThan(5);
    expect(estimate.minCalls).toBeGreaterThan(estimate.channels);
    expect(estimate.fullHistory).toBe(true);
  });
});

describe("B6: Discord flags the account mid-export", () => {
  it("REGRESSION: 403 40002 at request 40 -> stops at once, nothing more is read, resumable after the owner checks", async () => {
    const flaggedAt = Date.now();
    fake.control.restrict({ mode: "40002", after: 40 });
    const job = await runner.create(fullOptions);
    const failed = await waitJob(job.id, ["done", "failed"]);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("account_restricted");
    expect(failed.progress.flag).toMatchObject({ kind: "discord_40002", status: 403, discordCode: 40002 });
    // Exactly one request got the flag answer: the reader stopped there, nothing was read after it.
    expect(fake.control.state().config.restrict.hits).toBe(1);
    const reads = discordReads(flaggedAt);
    const at = reads.findIndex((r) => r.restricted);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(reads.slice(at + 1)).toEqual([]);
    // No channel was written off as "no access" because of the flag, and nothing is marked complete wrongly.
    const inaccessible = summary.channels.filter((c) => c.guildId && !c.accessible && c.type !== 4).length;
    const { rows: noAccess } = await q("SELECT count(*)::int AS n FROM export_cursor WHERE job_id = $1 AND state = 'no_access'", [job.id]);
    expect(noAccess[0].n).toBeLessThanOrEqual(inaccessible);
    // Every read stays stopped (also the gap backfill), and the export cannot be resumed until the owner lifts it.
    expect(reader.blocked).toMatchObject({ code: "account_restricted", kind: "discord_40002" });
    await expect(reader.get(`/channels/${summary.ids.chLong}/messages`, { limit: 100 })).rejects.toMatchObject({ code: "account_restricted" });
    await expect(runner.resume(job.id)).rejects.toMatchObject({ code: "reader_blocked" });

    // The owner verified the account: the flag is gone, reads allowed again; Discord rate limits on the way.
    fake.control.unrestrict();
    fake.control.config({ rateLimitEvery: 29 });
    reader.clearBlock?.();
    expect(await runner.resume(job.id)).toBe(true);
    const done = await waitJob(job.id, ["done", "failed"], 240_000);
    fake.control.config({ rateLimitEvery: 0 });
    expect(done.status).toBe("done");
    // Exact: every accessible channel's messages exactly once (no gap, no duplicate) after the stop + resume.
    const { rows } = await q("SELECT channel_id::text AS id, count(*)::int AS n FROM message GROUP BY channel_id");
    const stored = new Map(rows.map((r) => [r.id, r.n]));
    const problems = [];
    for (const c of summary.channels) {
      if (c.type === 4) continue;
      const n = stored.get(c.id) || 0;
      // 0.3.0: the export scope = every accessible server channel + the DMs of the Direct Messages panel
      const expected = c.kind === "guild" && SERVER_MESSAGE_TYPES.includes(c.type) ? Math.min(c.messageCount, SERVER_CHANNEL_MESSAGE_LIMIT) : c.messageCount;
      if (c.exported && n !== expected) problems.push(`${c.name || c.id}: ${n} != ${expected}`);
      if (!c.exported && n > 0) problems.push(`${c.name || c.id}: not in the export scope but ${n} stored`);
    }
    expect(problems).toEqual([]);
    expect(fake.control.state().rateLimited).toBeGreaterThan(0);
  }, 300_000);

  for (const [mode, code, kind] of [
    ["html403", "account_restricted", "non_json_403"],
    ["captcha", "captcha_required", "captcha"],
    ["forbidden", "account_restricted", "consecutive_403"],
    ["html429", "ip_rate_limited", "non_json_429"],
  ]) {
    it(`REGRESSION: ${mode} mid-export -> stops (${code} / ${kind})`, async () => {
      await q("DELETE FROM export_job");
      await q("DELETE FROM message WHERE source = 'export'");
      reader.clearBlock?.();
      fake.control.unrestrict();
      fake.control.restrict({ mode, after: 12 });
      const job = await runner.create(fullOptions);
      const failed = await waitJob(job.id, ["done", "failed"]);
      expect(failed.status).toBe("failed");
      expect(failed.error).toBe(code);
      expect(reader.blocked).toMatchObject({ code, kind });
      // A plain no-access channel is skipped; it takes 5 of them IN A ROW to stop; a flag answer stops at the first.
      const { hits } = fake.control.unrestrict();
      expect(hits).toBe(mode === "forbidden" ? 5 : 1);
      if (mode === "forbidden") {
        // The 4 refusals before the 5th looked like "no access" when they came: they are re-read on a resume.
        const { rows } = await q(
          "SELECT count(*)::int AS n FROM export_cursor WHERE job_id = $1 AND (state = 'no_access' OR threads_listed) AND channel_id = ANY($2::bigint[])",
          [job.id, reader.lastBlock?.recentChannels || []]
        );
        expect(reader.lastBlock.recentChannels.length).toBe(5);
        expect(rows[0].n).toBe(0);
      }
      reader.clearBlock?.();
    });
  }
});

describe("review #1/#4: the media phase and the read budget", () => {
  it("REGRESSION: a flag answer to an expired-link refresh (media phase) stops the job; the files stay pending for the resume", async () => {
    await q("DELETE FROM export_job");
    await q("DELETE FROM media");
    reader.clearBlock?.();
    fake.control.unrestrict();
    fake.control.config({ attachmentTtlSec: 1 }); // every signed attachment link is expired by the media phase
    fake.control.restrict({ mode: "40002", after: 0, match: "refresh" });
    const job = await runner.create({ ...fullOptions, servers: "selected", guildIds: [summary.ids.guildSmall], includeDms: false, includeMedia: true });
    const failed = await waitJob(job.id, ["done", "failed"], 240_000);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("account_restricted");
    expect(failed.phase).toBe("media");
    expect(reader.blocked?.kind).toBe("discord_40002");
    const { rows } = await q("SELECT status, count(*)::int AS n FROM media GROUP BY status");
    const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
    expect(by.pending || 0).toBeGreaterThan(0); // left for the resume, not written off as "failed"
    const { hits } = fake.control.unrestrict();
    expect(hits).toBe(1);
    // The owner checks the account; links live long again; the resume downloads them.
    fake.control.config({ attachmentTtlSec: 86400 });
    reader.clearBlock?.();
    expect(await runner.resume(job.id)).toBe(true);
    const done = await waitJob(job.id, ["done", "failed"], 240_000);
    expect(done.status).toBe("done");
    const { rows: after } = await q("SELECT count(*)::int AS n FROM media WHERE status = 'pending'");
    expect(after[0].n).toBe(0);
  }, 300_000);

  it("REGRESSION: the export read budget pauses the job (a long break) and it continues afterwards", async () => {
    await q("DELETE FROM export_job");
    reader.clearBlock?.();
    expect(reader.budget).toBeTruthy(); // 2b3d52f: no read budget at all
    const saved = { ...reader.budget };
    const already = reader.budgetUsage().hour; // export reads of the earlier tests in this file
    reader.budget.perHour = already + 15;
    const job = await runner.create({ ...fullOptions, includeMedia: false });
    const paused = await waitFor(async () => {
      const j = await runner.get(job.id);
      return j.status === "queued" && j.progress?.pausedFor === "read_budget" ? j : null;
    }, 60_000);
    expect(Date.parse(paused.progress.retryAt)).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect(reader.budgetUsage().hour).toBe(already + 15);
    // An hour later (simulated): the budget frees up and the job continues by itself from its checkpoints.
    reader.budget.perHour = saved.perHour;
    await q("UPDATE export_job SET progress = progress - 'retryAt' WHERE id = $1", [job.id]);
    runner.kick();
    const done = await waitJob(job.id, ["done", "failed"], 240_000);
    expect(done.status).toBe("done");
  }, 300_000);
});

async function waitFor(fn, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error("timed out");
    await sleep(100);
  }
}
