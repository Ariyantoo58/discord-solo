// The mini-jala on real Postgres + the deterministic AI stub (office-gateway protocol): which posts become leads,
// the verdict columns, retries, same-content reuse, "AI not configured" waiting, the own-key slot encryption.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { q } from "../../src/db/pool.js";
import { decryptSecret, describeAi, saveAiSettings } from "../../src/leads/ai-client.js";
import { Catcher, listLeads } from "../../src/leads/catcher.js";
import { ensureLeadFilterSeeded, invalidateLeadFilterCache } from "../../src/leads/filter-store.js";
import { startAiStub } from "../ai-stub/server.mjs";
import { recreateTestDb } from "./test-db.js";

let ai;
let catcher;
const ingest = new EventEmitter();
let seq = 1_100_000_000_000_000_000n;
const nextId = () => {
  seq += 4194304n;
  return String(seq);
};

function post({ content, channelId = "501", authorId = "900", type = 0, thread = null, info = {} }) {
  const id = nextId();
  return {
    message: { id, channel_id: thread ? thread.id : channelId, guild_id: "500", type, content, timestamp: new Date().toISOString(), author: { id: authorId, username: "poster" } },
    info: { kind: thread ? "thread" : "guild", name: thread ? thread.name : "jobs", parent_name: thread ? "job-board" : null, guild_name: "Studio Kecil", guild_id: "500", ...info },
    decision: { watched: true, leads: true },
    source: "realtime",
    thread,
    selfId: "1",
  };
}

async function settle() {
  for (let i = 0; i < 40; i += 1) {
    await catcher.process();
    const { rows } = await q("SELECT count(*)::int AS n FROM lead WHERE state IN ('queued', 'judging') AND (next_attempt_at IS NULL OR next_attempt_at <= now())");
    if (rows[0].n === 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  await recreateTestDb();
  ai = await startAiStub({ port: 18651 });
  await migrate();
  await q("DELETE FROM lead");
  await q("DELETE FROM setting");
  invalidateLeadFilterCache();
  expect((await ensureLeadFilterSeeded()).status).toBe("seeded");
  // Short gateway-error pause so the retry tests do not wait a minute (B4 breaker; its own tests: leads-budget.test.js).
  catcher = new Catcher({ hub: null, ingest, backoff: { baseMs: 50, maxMs: 200 } });
});

afterAll(async () => {
  catcher.stop();
  await ai.close();
});

describe("lead catcher", () => {
  it("judges a hiring post (approved, tier, columns) and a supply-side post (rejected)", async () => {
    await catcher.onMessage(post({ content: "Hiring: need a Unity developer for our mobile game, paid $800" }));
    await catcher.onMessage(post({ content: "[LFW] Unity dev available for hire, DM me" }));
    await settle();
    const approved = await listLeads({ view: "approved" });
    expect(approved.items).toHaveLength(1);
    const seedVersion = JSON.parse(fs.readFileSync(new URL("../../seed/lead_filter_seed.json", import.meta.url), "utf8")).version;
    expect(approved.items[0]).toMatchObject({ verdict: "approved", tier: 1, engine: "Unity", rate: "$800", state: "judged", filter_version: seedVersion, model: "stub-model-1" });
    expect(approved.items[0].url).toMatch(/^http:\/\/127\.0\.0\.1:18650\/channels\/500\/501\/\d+$|^https:\/\/discord\.com\/channels\/500\/501\/\d+$/);
    const rejected = await listLeads({ view: "rejected" });
    expect(rejected.items[0].reason).toMatch(/R1/);
    const call = ai.calls.at(-1).payload;
    expect(call.model).toBeUndefined();
    expect(call.reasoning_effort).toBe("medium");
    expect(call.response_format.json_schema.strict).toBe(true);
    expect(call.messages[1].content).toMatch(/^source: discord\nserver: Studio Kecil\nchannel: #jobs\nthread_title: -\nposted_at: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\njudged_at: /);
  });

  it("skips our own posts, system lines, thread replies; a forum post's first message is a lead with its title", async () => {
    const before = ai.calls.length;
    await catcher.onMessage({ ...post({ content: "need a dev" }), selfId: "900" });
    await catcher.onMessage(post({ content: "joined", type: 7 }));
    const thread = { id: nextId(), name: "Need Godot programmer, $40/hr" };
    const reply = post({ content: "interested!", thread });
    await catcher.onMessage({ ...reply, thread: null });
    const starter = post({ content: "Looking for a Godot programmer for a roguelike", thread });
    starter.message.id = thread.id;
    await catcher.onMessage(starter);
    await settle();
    const { rows } = await q("SELECT thread_title, channel_name, source FROM lead WHERE message_id = $1", [thread.id]);
    expect(rows[0]).toEqual({ thread_title: thread.name, channel_name: "job-board", source: "thread" });
    const { rows: count } = await q("SELECT count(*)::int AS n FROM lead");
    expect(count[0].n).toBe(3);
    expect(ai.calls.length - before).toBe(1);
  });

  it("retries a failed AI call later, and reuses the verdict for the same content", async () => {
    await catcher.onMessage(post({ content: "Hiring a Unity dev AI_FAIL_ONCE $100" }));
    await settle();
    const { rows: waiting } = await q("SELECT id, state, error_code, attempts, gateway_errors, next_attempt_at FROM lead WHERE body LIKE '%AI_FAIL_ONCE%'");
    // B4: a gateway 5xx is the gateway's problem: the lead keeps its tries (attempts 0) and waits behind the pause.
    expect(waiting[0]).toMatchObject({ state: "queued", error_code: "http_5xx", attempts: 0, gateway_errors: 1 });
    expect(new Date(waiting[0].next_attempt_at).getTime()).toBeGreaterThan(Date.now());
    await q("UPDATE lead SET next_attempt_at = now() WHERE id = $1", [waiting[0].id]);
    await new Promise((r) => setTimeout(r, 250)); // the (shortened) pause ends
    await settle();
    const { rows: judged } = await q("SELECT state, verdict FROM lead WHERE id = $1", [waiting[0].id]);
    expect(judged[0]).toEqual({ state: "judged", verdict: "approved" });

    const calls = ai.calls.length;
    await catcher.onMessage(post({ content: "Hiring: need a Unity developer for our mobile game, paid $800", authorId: "901" }));
    await settle();
    expect(ai.calls.length).toBe(calls);
    const { rows: reused } = await q("SELECT reused_from, verdict FROM lead WHERE reused_from IS NOT NULL");
    expect(reused).toHaveLength(1);
  });

  it("waits (does not fail) while the AI is not configured; the own-key slot stores the key encrypted", async () => {
    const saved = await saveAiSettings({ mode: "own", own: { baseUrl: "http://127.0.0.1:1", model: "x" } });
    expect(saved.own.configured).toBe(false);
    await catcher.onMessage(post({ content: "Hiring a Roblox scripter, paid $50" }));
    await settle();
    const { rows } = await q("SELECT state, error_code FROM lead WHERE body LIKE '%Roblox scripter%'");
    expect(rows[0]).toEqual({ state: "queued", error_code: "ai_not_configured" });

    await saveAiSettings({ mode: "own", own: { baseUrl: "http://127.0.0.1:1", model: "x", apiKey: "sk-test-1234567890" } });
    const { rows: stored } = await q("SELECT value FROM setting WHERE key = 'ai'");
    expect(JSON.stringify(stored[0].value)).not.toContain("sk-test-1234567890");
    expect(decryptSecret(stored[0].value.own.keyEnc)).toBe("sk-test-1234567890");
    const described = await describeAi();
    expect(described.own).toMatchObject({ configured: true, keyLast4: "7890" });
    expect(JSON.stringify(described)).not.toContain("sk-test");
    await saveAiSettings({ mode: "office" });
    await q("UPDATE lead SET next_attempt_at = now() WHERE state = 'queued'");
    await settle();
    const { rows: after } = await q("SELECT state FROM lead WHERE body LIKE '%Roblox scripter%'");
    expect(after[0].state).toBe("judged");
  });

  it("status changes (contacted / ignored) and listing filters", async () => {
    const { items } = await listLeads({ view: "approved" });
    await catcher.setStatus(items[0].id, "contacted");
    await expect(catcher.setStatus(items[0].id, "hacked")).rejects.toMatchObject({ code: "invalid_status" });
    const contacted = await listLeads({ view: "approved", status: "contacted" });
    expect(contacted.items.map((l) => l.id)).toEqual([items[0].id]);
    expect(contacted.counts.approved).toBeGreaterThan(1);
  });
});
