// 0.3.0 R3: AI on chosen server channels AND DMs, on the whole app in-process (harness.js) + the fake Discord + the AI
// stub + real Postgres. A DM ticked for leads is judged and links to discord.com/channels/@me/...; the owner's custom
// filters (a name + an instruction in plain words) are judged on the channels / DMs they are assigned to, through the
// same AI path, one shared budget, a strict JSON schema, and an AI error never loses the message. Every REGRESSION
// case fails on ff2b45a (no DM watch, no custom filters).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { claudeCompletion } from "../../src/ai/claude-cli.js";
import { migrate } from "../../src/db/migrate.js";
import { q } from "../../src/db/pool.js";
import { startAiStub } from "../ai-stub/server.mjs";
import { startFakeDiscord } from "../fake-discord/index.mjs";
import { seedClaudeFixture, stubClaudeCompletion } from "./claude-fixture.js";
import { asGateway, loginFake, sleep, startHarness, waitUntil } from "./harness.js";
import { recreateTestDb } from "./test-db.js";

vi.mock(import("../../src/ai/claude-cli.js"), async (original) => ({
  ...(await original()),
  claudeCompletion: vi.fn(),
}));

let fake;
let ai;
let token;
let ids;
let h = null;
const NO_BIG = { firstDelayMinMs: 3_600_000, firstDelayMaxMs: 3_600_000 };
// short gateway-error pause so the fail-safe case does not wait a minute
const catcherOptions = { backoff: { baseMs: 50, maxMs: 200 } };

async function post(channelId, content, authorKey = null) {
  const record = fake.world.createMessage({ channelId, content, ...(authorKey ? { authorId: ids[authorKey] } : {}) });
  await h.dispatch("MESSAGE_CREATE", asGateway(fake, record));
  return record;
}

async function settle(rounds = 60) {
  for (let i = 0; i < rounds; i += 1) {
    await h.app.catcher.process();
    const { rows } = await q(
      `SELECT (SELECT count(*) FROM lead WHERE state IN ('queued', 'judging') AND (next_attempt_at IS NULL OR next_attempt_at <= now()))::int
            + (SELECT count(*) FROM filter_hit WHERE state IN ('queued', 'judging') AND (next_attempt_at IS NULL OR next_attempt_at <= now()))::int AS n`
    ).catch(() => ({ rows: [{ n: 0 }] }));
    if (rows[0].n === 0) return;
    await sleep(50);
  }
}

beforeAll(async () => {
  await recreateTestDb();
  await migrate();
  ai = await startAiStub({ port: 18651 });
  vi.mocked(claudeCompletion).mockImplementation(stubClaudeCompletion);
  await seedClaudeFixture();
  fake = await startFakeDiscord({ port: 18650, seed: 13, options: { captcha: false } });
  ids = fake.world.summary().ids;
  token = await loginFake(fake);
});

afterEach(async () => {
  ai.setMode("ok");
  await h?.app.close();
  h = null;
});

afterAll(async () => {
  await fake?.close();
  await ai?.close();
});

describe("R3: leads on DMs", () => {
  it("REGRESSION: a DM ticked 'leads (AI)' in the watch list is judged; its lead links to discord.com/channels/@me/<dm>/<message>", async () => {
    h = await startHarness({ fake, token, appOptions: { catcherOptions, bigServerOptions: { timings: NO_BIG } } });
    await h.connect();
    const saved = await h.http("/watch", { method: "PUT", body: { items: [{ channelId: ids.dmB, leads: true }] } });
    expect(saved.json.find((w) => w.channelId === ids.dmB)).toMatchObject({ leads: true });
    const structure = (await h.http("/structure")).json;
    expect(structure.dms.some((d) => d.id === ids.dmB)).toBe(true); // the picker lists DMs
    const record = await post(ids.dmB, "Hiring: need a Unity developer for my mobile game, paid $900", "userB");
    const lead = await waitUntil(async () => {
      const { items } = (await h.http("/leads?view=approved")).json;
      return items.find((item) => item.message_id === record.id);
    }, { label: "approved lead for the watched DM message" });
    expect(lead).toMatchObject({ verdict: "approved", url: `https://discord.com/channels/@me/${ids.dmB}/${record.id}`, server_name: "Direct Message" });
    // the per-tick default stays off: an unticked DM is never sent to the AI
    const calls = ai.calls.length;
    await post(ids.dmLong, "Hiring: need a Godot developer, paid $500", "userA");
    await settle();
    expect(ai.calls.length).toBe(calls);
  });
});

describe("R3: custom AI filters", () => {
  it("REGRESSION: create a filter, assign it to a channel and a DM, matching messages show with the filter's name; handled / ignored", async () => {
    h = await startHarness({ fake, token, appOptions: { catcherOptions, bigServerOptions: { timings: NO_BIG } } });
    await h.connect();
    const created = await h.http("/ai-filters", { method: "POST", body: { name: "Price requests", instruction: "price or quote" } });
    expect(created.status).toBe(200);
    const filter = created.json;
    expect(filter).toMatchObject({ name: "Price requests", enabled: true });
    expect((await h.http("/ai-filters", { method: "POST", body: { name: "", instruction: "x" } })).status).toBe(400);
    const watch = await h.http("/watch", {
      method: "PUT",
      body: { items: [{ channelId: ids.chGeneral, filters: [filter.id] }, { channelId: ids.dmB, filters: [filter.id] }] },
    });
    expect(watch.json.find((w) => w.channelId === ids.chGeneral).filters).toEqual([filter.id]);
    const ask = await post(ids.chGeneral, "What price would you charge to build a small mobile game?", "userA");
    const chat = await post(ids.chGeneral, "hello everyone, how are you", "userA");
    const dmAsk = await post(ids.dmB, "Can I get a quote for porting a game?", "userB");
    await post(ids.chJobs, "What price would you charge to build a game?", "userA"); // not assigned: never judged
    await settle();
    const matched = (await h.http("/filter-hits?view=matched")).json;
    expect(matched.items.map((i) => i.message_id).sort()).toEqual([ask.id, dmAsk.id].sort());
    expect(matched.items.every((i) => i.filter_name === "Price requests" && i.reason)).toBe(true);
    expect(matched.items.find((i) => i.message_id === dmAsk.id).url).toBe(`https://discord.com/channels/@me/${ids.dmB}/${dmAsk.id}`);
    const unmatched = (await h.http("/filter-hits?view=unmatched")).json;
    expect(unmatched.items.map((i) => i.message_id)).toEqual([chat.id]);
    // the same AI path: strict JSON schema, the owner's instruction in the system message, the post as contract-v2 data
    const call = ai.calls.at(-1).payload;
    expect(call.response_format).toMatchObject({ type: "json_schema", json_schema: { name: "custom_filter", strict: true } });
    expect(call.messages[0].content).toContain("price or quote");
    expect(call.messages[0].content).toContain("Write the reason in English regardless of the language of the message or the filter instruction.");
    expect(call.messages[1].content).toMatch(/^source: discord\nserver: /);
    // marked like leads
    const hit = matched.items.find((i) => i.message_id === ask.id);
    expect((await h.http(`/filter-hits/${hit.id}/status`, { method: "POST", body: { status: "handled" } })).json.status).toBe("handled");
    expect((await h.http(`/filter-hits/${hit.id}/status`, { method: "POST", body: { status: "ignored" } })).json.status).toBe("ignored");
    expect((await h.http(`/filter-hits/${hit.id}/status`, { method: "POST", body: { status: "hacked" } })).status).toBe(400);
    expect((await h.http("/filter-hits?view=matched&status=ignored")).json.items.map((i) => i.id)).toEqual([hit.id]);
    // off = nothing new is judged; deleted = its assignments go with it
    await h.http(`/ai-filters/${filter.id}`, { method: "PUT", body: { enabled: false } });
    const calls = ai.calls.length;
    await post(ids.chGeneral, "Could I get the price again?", "userA");
    await settle();
    expect(ai.calls.length).toBe(calls);
    expect((await h.http(`/ai-filters/${filter.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await h.http("/watch")).json.find((w) => w.channelId === ids.chGeneral).filters).toEqual([]);
  });

  it("REGRESSION: leads and custom filters share ONE AI budget (the hourly cap counts both)", async () => {
    await q("DELETE FROM ai_call");
    h = await startHarness({ fake, token, appOptions: { catcherOptions: { ...catcherOptions, caps: { perHour: 3, perDay: 100 } }, bigServerOptions: { timings: NO_BIG } } });
    await h.connect();
    const filter = (await h.http("/ai-filters", { method: "POST", body: { name: "Prices", instruction: "price" } })).json;
    await h.http("/watch", { method: "PUT", body: { items: [{ channelId: ids.chJobs, leads: true, filters: [filter.id] }] } });
    for (let i = 0; i < 3; i += 1) await post(ids.chJobs, `Hiring a Unity dev, what is the price? paid $${300 + i}`, "userA");
    await settle();
    const { rows } = await q("SELECT count(*)::int AS n, count(lead_id)::int AS leads, count(filter_hit_id)::int AS hits FROM ai_call");
    expect(rows[0].n).toBe(3);
    expect(rows[0].leads).toBeGreaterThan(0);
    expect(rows[0].hits).toBeGreaterThan(0);
    const status = (await h.http("/status")).json.leads;
    expect(status.quota).toMatchObject({ capped: true, hour: { used: 3, cap: 3 } });
    const waiting = (await q("SELECT count(*)::int AS n FROM filter_hit WHERE state = 'queued' AND error_code = 'ai_quota'")).rows[0].n;
    const waitingLeads = (await q("SELECT count(*)::int AS n FROM lead WHERE state = 'queued' AND error_code = 'ai_quota'")).rows[0].n;
    expect(waiting + waitingLeads).toBe(3);
  });

  it("REGRESSION: an AI error never loses a message: it is stored, its filter row waits (no try burned) and is judged later", async () => {
    await q("DELETE FROM ai_call");
    h = await startHarness({ fake, token, appOptions: { catcherOptions, bigServerOptions: { timings: NO_BIG } } });
    await h.connect();
    const filter = (await h.http("/ai-filters", { method: "POST", body: { name: "Quotes", instruction: "quote" } })).json;
    await h.http("/watch", { method: "PUT", body: { items: [{ channelId: ids.chDev, filters: [filter.id] }] } });
    ai.setMode("fail503");
    const record = await post(ids.chDev, "Could I get a quote for 20 character sprites?", "userA");
    await settle(5);
    expect((await q("SELECT 1 FROM message WHERE id = $1", [record.id])).rows).toHaveLength(1);
    const waiting = (await q("SELECT state, error_code, attempts FROM filter_hit WHERE message_id = $1", [record.id])).rows[0];
    // waiting behind the gateway-error pause ("http_5xx", then "ai_paused" while the pause lasts), no try burned
    expect(waiting).toMatchObject({ state: "queued", attempts: 0 });
    expect(["http_5xx", "ai_paused"]).toContain(waiting.error_code);
    ai.setMode("ok");
    await q("UPDATE filter_hit SET next_attempt_at = now() WHERE message_id = $1", [record.id]);
    await sleep(300); // the (shortened) pause ends
    await settle();
    const judged = (await q("SELECT state, matched FROM filter_hit WHERE message_id = $1", [record.id])).rows[0];
    expect(judged).toEqual({ state: "judged", matched: true });
  });

  it("judges a watched message with the selected Claude profile and records its usage", async () => {
    await q("DELETE FROM ai_call");
    h = await startHarness({ fake, token, appOptions: { catcherOptions, bigServerOptions: { timings: NO_BIG } } });
    await h.connect();
    const first = await h.http("/claude/accounts", { method: "POST", body: { label: "First account" } });
    const selected = await h.http("/claude/accounts", { method: "POST", body: { label: "Selected account" } });
    const select = () => h.http("/settings/ai", { method: "PUT", body: { mode: "claude", claudeAccountId: selected.json.id } });
    expect((await h.http("/settings/ai", { method: "PUT", body: { mode: "office" } })).json.error).toBe("claude_only");
    expect((await h.http("/settings/ai", { method: "PUT", body: { mode: "own", own: { baseUrl: ai.url } } })).json.error).toBe("claude_only");
    expect((await select()).status).toBe(409);
    await q("UPDATE claude_account SET status = 'active' WHERE id IN ($1, $2)", [first.json.id, selected.json.id]);
    expect((await select()).json).toMatchObject({ mode: "claude", claude: { configured: true, accountId: selected.json.id } });
    vi.mocked(claudeCompletion).mockResolvedValue({
      model: "claude-fixture",
      choices: [{ message: { content: '{"match":true,"reason":"Requests a quote."}' } }],
    });
    const filter = (await h.http("/ai-filters", { method: "POST", body: { name: "Claude quotes", instruction: "quote" } })).json;
    await h.http("/watch", { method: "PUT", body: { items: [{ channelId: ids.chDev, filters: [filter.id] }] } });
    const calls = ai.calls.length;
    const record = await post(ids.chDev, "Can I get a quote for 17 new sprites?", "userA");
    const hit = await waitUntil(async () => {
      await h.app.catcher.process();
      const { items } = (await h.http("/filter-hits?view=matched")).json;
      return items.find((item) => item.message_id === record.id);
    }, { label: "matched filter result from selected Claude account" });
    expect(hit).toMatchObject({ matched: true, model: "claude-fixture" });
    expect(claudeCompletion).toHaveBeenCalledWith(
      selected.json.id,
      expect.objectContaining({
        response_format: expect.objectContaining({ type: "json_schema" }),
        messages: [expect.objectContaining({ role: "system" }), expect.objectContaining({ content: expect.stringContaining("17 new sprites") })],
      }),
      expect.anything()
    );
    const { accounts } = (await h.http("/claude/accounts")).json;
    expect(accounts.find((account) => account.id === selected.json.id).lastUsedAt).toBeTruthy();
    expect(accounts.find((account) => account.id === first.json.id).lastUsedAt).toBeNull();
    expect(ai.calls.length).toBe(calls);
  });
});
