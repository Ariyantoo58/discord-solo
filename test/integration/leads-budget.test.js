// B4 (FIXLIST-2026-11-24): the lead catcher can never flood the SHARED office AI gateway. Real Postgres
// (discord_solo_test) + the AI stub with gateway-wide failure modes. Every case fails on 2b3d52f.
import { EventEmitter } from "node:events";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeError, claudeCompletion } from "../../src/ai/claude-cli.js";
import { migrate } from "../../src/db/migrate.js";
import { q } from "../../src/db/pool.js";
import { chatCompletion } from "../../src/leads/ai-client.js";
import { createFilter } from "../../src/leads/ai-filters.js";
import { Catcher } from "../../src/leads/catcher.js";
import { ensureLeadFilterSeeded, invalidateLeadFilterCache } from "../../src/leads/filter-store.js";
import { loadWatch, setWatch, watchInfo } from "../../src/monitor/watch.js";
import { startAiStub } from "../ai-stub/server.mjs";
import { seedClaudeFixture, stubClaudeCompletion } from "./claude-fixture.js";
import { recreateTestDb } from "./test-db.js";

let ai;
let accountId;
vi.mock(import("../../src/ai/claude-cli.js"), async (original) => ({
  ...(await original()),
  claudeCompletion: vi.fn(),
}));
const ingest = new EventEmitter();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Snowflakes made from "now" so a post's own time is real (leads_since compares it).
let bump = 0n;
const idAt = (ms) => {
  bump += 1n;
  return (((BigInt(ms) - 1420070400000n) << 22n) + bump).toString();
};

function post(content, { channelId = "601", ms = Date.now(), decision } = {}) {
  const id = idAt(ms);
  return {
    message: { id, channel_id: channelId, guild_id: "600", type: 0, content, timestamp: new Date(ms).toISOString(), author: { id: "901", username: "poster" } },
    info: { kind: "guild", name: "jobs", guild_name: "Small Studio", guild_id: "600" },
    decision: decision ?? { watched: true, leads: true },
    source: "realtime",
    thread: null,
    selfId: "1",
  };
}

async function drain(catcher, rounds = 30) {
  for (let i = 0; i < rounds; i += 1) {
    await catcher.process();
    await sleep(20);
  }
}

const chatCalls = () => ai.calls.length;

beforeAll(async () => {
  await recreateTestDb();
  ai = await startAiStub({ port: 18651 });
  await migrate();
  vi.mocked(claudeCompletion).mockImplementation(stubClaudeCompletion);
  accountId = await seedClaudeFixture();
  invalidateLeadFilterCache();
  await ensureLeadFilterSeeded();
  await q("INSERT INTO guild (id, name) VALUES (600, 'Small Studio') ON CONFLICT DO NOTHING");
  await q(
    `INSERT INTO channel (id, guild_id, kind, type, name) VALUES (601, 600, 'guild', 0, 'jobs'), (602, 600, 'guild', 0, 'chat'),
       (603, 600, 'guild', 0, 'hiring') ON CONFLICT DO NOTHING`
  );
});

afterAll(async () => {
  await ai.close();
});

beforeEach(async () => {
  ai.setMode("ok");
  await q("UPDATE claude_account SET status = 'active' WHERE id = $1", [accountId]);
  await q("DELETE FROM lead");
  await q("DELETE FROM ai_call");
});

describe("B4: leads are an explicit opt-in per channel", () => {
  it("REGRESSION: watching a channel does not judge its posts; only a channel ticked for leads does", async () => {
    // The watch picker sends { channelId } for a watched channel and { channelId, leads: true } only when ticked.
    const list = await setWatch([{ channelId: "601", leads: true }, { channelId: "602" }]);
    expect(list.find((w) => w.channelId === "602").leads).toBe(false);
    expect(list.find((w) => w.channelId === "601").leads).toBe(true);
    const { rows } = await q("SELECT channel_id::text, leads, leads_since FROM watch ORDER BY channel_id");
    expect(rows.find((r) => r.channel_id === "602")).toMatchObject({ leads: false, leads_since: null });
    expect(rows.find((r) => r.channel_id === "601").leads_since).not.toBeNull();
    // A plain watched channel: the ingest's decision says leads false -> no lead, no AI call.
    const catcher = new Catcher({ hub: null, ingest, caps: { perHour: 50, perDay: 500 } });
    const chatInfo = await watchInfo("602");
    await catcher.onMessage(post("Hiring: Unity dev needed, $500", { channelId: "602", decision: { ...chatInfo, store: true } }));
    const jobsInfo = await watchInfo("601");
    await catcher.onMessage(post("Hiring: Unity dev needed, $700", { channelId: "601", decision: { ...jobsInfo, store: true } }));
    await drain(catcher, 5);
    const { rows: leads } = await q("SELECT channel_id::text, state FROM lead");
    expect(leads).toEqual([{ channel_id: "601", state: "judged" }]);
    expect(chatCalls()).toBeGreaterThan(0);
    catcher.stop();
  });

  it("backfilled posts before activation are excluded from Leads and Filter AI, even within one second", async () => {
    const filter = await createFilter({ name: "Before watch", instruction: "budget for a developer" });
    await setWatch([{ channelId: "603", leads: true, filters: [filter.id] }]);
    await loadWatch();
    const info = await watchInfo("603");
    expect(info.leadsSince).toBeTruthy();
    const catcher = new Catcher({ hub: null, ingest, caps: { perHour: 50, perDay: 500 } });
    const before = chatCalls();
    const activatedAt = Date.parse(info.leadsSince);
    const backfill = (content, ms) => ({ ...post(content, { channelId: "603", ms, decision: info }), source: "backfill" });
    await catcher.onMessage(backfill("Hiring: Godot developer, budget $300 (posted last week)", activatedAt - 7 * 86_400_000));
    await catcher.onMessage(backfill("Hiring: Godot developer, budget $300 (posted just before watch)", activatedAt - 500));
    await catcher.onMessage(backfill("Hiring: Godot developer, budget $300 (posted after watch)", activatedAt + 500));
    await drain(catcher, 5);
    const { rows } = await q("SELECT body FROM lead");
    expect(rows.map((r) => r.body)).toEqual([expect.stringContaining("posted after watch")]);
    const { rows: hits } = await q("SELECT body FROM filter_hit WHERE filter_id = $1", [filter.id]);
    expect(hits.map((r) => r.body)).toEqual([expect.stringContaining("posted after watch")]);
    expect(chatCalls() - before).toBe(2);
    // Turning leads off and on again moves leads_since; keeping them on does not.
    const first = (await q("SELECT leads_since FROM watch WHERE channel_id = 603")).rows[0].leads_since;
    await sleep(20);
    await setWatch([{ channelId: "603", leads: true }]);
    expect((await q("SELECT leads_since FROM watch WHERE channel_id = 603")).rows[0].leads_since).toEqual(first);
    await setWatch([{ channelId: "603", leads: false }]);
    expect((await q("SELECT leads, leads_since FROM watch WHERE channel_id = 603")).rows[0]).toEqual({ leads: false, leads_since: null });
    catcher.stop();
  });
});

describe("B4: a hard hourly + daily cap on AI calls", () => {
  it("REGRESSION: the hourly cap is reached mid-hour -> calls stop, the rest wait as 'ai_quota', no attempt burned", async () => {
    const catcher = new Catcher({ hub: null, ingest, caps: { perHour: 3, perDay: 100 } });
    const before = chatCalls();
    for (let i = 0; i < 6; i += 1) await catcher.onMessage(post(`Hiring: need a Unity developer #${i}, paid $${100 + i}`));
    await drain(catcher);
    expect(chatCalls() - before).toBe(3);
    const { rows } = await q("SELECT state, error_code, attempts FROM lead ORDER BY id");
    expect(rows.filter((r) => r.state === "judged")).toHaveLength(3);
    const waiting = rows.filter((r) => r.state === "queued");
    expect(waiting).toHaveLength(3);
    expect(waiting.every((r) => r.error_code === "ai_quota" && r.attempts === 0)).toBe(true);
    const usage = await catcher.usage();
    expect(usage).toMatchObject({ capped: true, cappedBy: "hour", hour: { used: 3, cap: 3 } });
    expect(Date.parse(usage.resumesAt)).toBeGreaterThan(Date.now() + 50 * 60_000);
    // An hour later (the calls age out) the queue continues by itself.
    await q("UPDATE ai_call SET at = at - interval '61 minutes'");
    await drain(catcher);
    expect(chatCalls() - before).toBe(6);
    expect((await q("SELECT count(*)::int AS n FROM lead WHERE state = 'judged'")).rows[0].n).toBe(6);
    catcher.stop();
  });

  it("the daily cap holds across hours; a cap of 0 means no AI call at all", async () => {
    const catcher = new Catcher({ hub: null, ingest, caps: { perHour: 100, perDay: 2 } });
    const before = chatCalls();
    for (let i = 0; i < 3; i += 1) await catcher.onMessage(post(`Hiring: Roblox scripter #${i}, $${50 + i}`));
    await drain(catcher);
    expect(chatCalls() - before).toBe(2);
    expect((await catcher.usage()).cappedBy).toBe("day");
    catcher.stop();
    await q("DELETE FROM lead");
    const off = new Catcher({ hub: null, ingest, caps: { perHour: 0, perDay: 0 } });
    const before2 = chatCalls();
    await off.onMessage(post("Hiring: anything, $10"));
    await drain(off, 5);
    expect(chatCalls()).toBe(before2);
    off.stop();
  });
});

describe("B4: gateway errors pause every call (no retry storm) and never burn a lead's tries", () => {
  it("REGRESSION: the gateway answers 503 to everything -> ONE call, then a pause; leads wait, none fail", async () => {
    const catcher = new Catcher({ hub: null, ingest, caps: { perHour: 100, perDay: 1000 }, backoff: { baseMs: 1500, maxMs: 6000 } });
    ai.setMode("fail503");
    const before = chatCalls();
    for (let i = 0; i < 10; i += 1) await catcher.onMessage(post(`Hiring: Unreal dev #${i}, $${200 + i}`));
    await drain(catcher); // ~1 s of ticks inside the 1.5 s pause
    expect(chatCalls() - before).toBe(1);
    expect(catcher.breaker).toMatchObject({ code: "http_5xx", failures: 1 });
    const { rows } = await q("SELECT state, attempts FROM lead");
    expect(rows.every((r) => r.state === "queued" && r.attempts === 0)).toBe(true);
    // The pause ends: one probe call; still 503 -> a longer pause (doubling).
    await sleep(1600);
    await drain(catcher, 10);
    expect(chatCalls() - before).toBe(2);
    expect(catcher.breaker.failures).toBe(2);
    expect(catcher.breaker.until - Date.now()).toBeGreaterThan(2000);
    // The gateway is back: after the pause every lead is judged.
    ai.setMode("ok");
    catcher.breaker.until = Date.now();
    await q("UPDATE lead SET next_attempt_at = now()");
    await drain(catcher);
    expect((await q("SELECT count(*)::int AS n FROM lead WHERE state = 'judged'")).rows[0].n).toBe(10);
    expect(catcher.breaker).toBeNull();
    catcher.stop();
  });

  it("a gateway that hangs: the call times out, the breaker opens, nothing piles up", async () => {
    const catcher = new Catcher({ hub: null, ingest, caps: { perHour: 100, perDay: 1000 }, backoff: { baseMs: 5000, maxMs: 5000 }, judgeTimeoutMs: 600 });
    ai.setMode("hang");
    const before = chatCalls();
    for (let i = 0; i < 4; i += 1) await catcher.onMessage(post(`Hiring: Godot dev #${i}, $${300 + i}`));
    await drain(catcher, 40);
    expect(chatCalls() - before).toBe(1);
    expect(catcher.breaker?.code).toBe("timeout");
    expect((await q("SELECT count(*)::int AS n FROM lead WHERE state = 'failed'")).rows[0].n).toBe(0);
    catcher.stop();
  });

  it("an expired Claude login (401) pauses calls and keeps leads queued", async () => {
    const catcher = new Catcher({ hub: null, ingest, caps: { perHour: 100, perDay: 1000 }, backoff: { baseMs: 1000, maxMs: 60_000 } });
    await q("UPDATE claude_account SET checked_at = '2026-12-01T01:00:00.123456Z' WHERE id = $1", [accountId]);
    ai.setMode("auth401");
    for (let i = 0; i < 3; i += 1) await catcher.onMessage(post(`Hiring: Unity dev #${i}, $${400 + i}`));
    await drain(catcher, 10);
    expect(catcher.breaker).toMatchObject({ code: "auth" });
    expect(catcher.breaker.until - Date.now()).toBeGreaterThan(50_000);
    const { rows } = await q("SELECT state FROM lead");
    expect(rows.every((r) => r.state === "queued")).toBe(true);
    const status = await catcher.status();
    expect(status.breaker).toMatchObject({ code: "auth" });
    expect((await q("SELECT status FROM claude_account WHERE id = $1", [accountId])).rows[0].status).toBe("expired");
    catcher.stop();
  });

  it("an earlier failed call does not expire a Claude profile checked again while the call was in flight", async () => {
    await q("UPDATE claude_account SET checked_at = '2026-12-01T01:00:00.123456Z' WHERE id = $1", [accountId]);
    vi.mocked(claudeCompletion).mockImplementationOnce(async () => {
      await q("UPDATE claude_account SET checked_at = checked_at + interval '1 microsecond' WHERE id = $1", [accountId]);
      throw new ClaudeError(401, "claude_login_required");
    });
    await expect(chatCompletion({}, {})).rejects.toMatchObject({ status: 401 });
    expect((await q("SELECT status FROM claude_account WHERE id = $1", [accountId])).rows[0].status).toBe("active");
  });

  it("makes no AI call when no lead is waiting", async () => {
    const catcher = new Catcher({ hub: null, ingest });
    const calls = chatCalls();
    await drain(catcher, 10);
    expect(chatCalls()).toBe(calls);
    catcher.stop();
  });
});

describe("review #9: a long gateway outage never turns a waiting lead into 'Failed'", () => {
  it("REGRESSION: one lead, 503 for many probes in a row -> still queued, judged when the gateway is back", async () => {
    const catcher = new Catcher({ hub: null, ingest, caps: { perHour: 1000, perDay: 10_000 }, backoff: { baseMs: 20, maxMs: 40 } });
    ai.setMode("fail503");
    const callsBefore = ai.calls.length;
    await catcher.onMessage(post("Hiring: Unity dev for a long outage, $640"));
    const idle = async () => {
      while (catcher.busy) await sleep(10); // a judge already in flight (onMessage starts one) finishes first
    };
    for (let i = 0; i < 12; i += 1) {
      // time passes: the pause ends and the lead is due again (each round = one probe call)
      await idle();
      await q("UPDATE lead SET next_attempt_at = now() WHERE state = 'queued'");
      if (catcher.breaker) catcher.breaker.until = 0;
      await catcher.process();
      await idle();
    }
    expect(ai.calls.slice(callsBefore).filter((c) => c.mode === "fail503").length).toBeGreaterThanOrEqual(5); // really probed many times
    const { rows } = await q("SELECT state, attempts, gateway_errors FROM lead");
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe("queued");
    expect(rows[0].gateway_errors).toBeLessThanOrEqual(1);
    ai.setMode("ok");
    await q("UPDATE lead SET next_attempt_at = now()");
    if (catcher.breaker) catcher.breaker.until = 0;
    await drain(catcher, 5);
    expect((await q("SELECT state FROM lead")).rows[0].state).toBe("judged");
    catcher.stop();
  });
});
