// ONE synthetic lead-filter call through Solo's configured AI path (the office gateway over the SSH tunnel): a fake
// job post goes through THE lead filter exactly like a real watched post (same system text, contract v2 user
// message, strict schema). Nothing is stored. Prints the verdict and who answered; never prints a key.
//   docker compose exec app node scripts/ai-canary.js
// 0.3.0: `--custom` sends ONE synthetic call through a custom AI filter instead (its own strict json_schema
// "custom_filter"), to check the gateway accepts that schema too:
//   docker compose exec app node scripts/ai-canary.js --custom
import { closeDb } from "../src/db/pool.js";
import { aiReachable, describeAi } from "../src/leads/ai-client.js";
import { judgeCustom } from "../src/leads/ai-filters.js";
import { getLeadFilter } from "../src/leads/filter-store.js";
import { judgePost } from "../src/leads/judge.js";
import { renderFilterUserMessage } from "../src/leads/lead-filter-message.js";

const custom = process.argv.includes("--custom");

try {
  const ai = await describeAi();
  const reachable = await aiReachable();
  const filter = await getLeadFilter();
  if (!filter.ok && !custom) throw new Error(`no usable filter: ${filter.error}`);
  const now = new Date().toISOString();
  const userMessage = renderFilterUserMessage({
    source: "discord",
    server: "Discord Solo canary",
    channel: "canary",
    thread_title: null,
    posted_at: now,
    judged_at: now,
    author_is_bot: false,
    url: null,
    input: "text",
    body: custom
      ? "[CANARY - synthetic test post, ignore] Halo, boleh minta penawaran harga untuk bikin game puzzle 2D di Android?"
      : "[CANARY - synthetic test post, ignore] Hiring: we need a Unity developer for a 2D mobile puzzle game, about 4 weeks of work, paid $800 per milestone. DM me with your portfolio.",
  });
  if (custom) {
    const result = await judgeCustom({
      filter: { name: "Canary: minta harga", instruction: "pesan yang minta harga atau penawaran" },
      userMessage,
      effort: filter.ok ? filter.filter.effort || "medium" : "medium",
      timeoutMs: 180_000,
    });
    console.log(
      JSON.stringify({
        path: ai.office.host,
        reachable,
        kind: "custom_filter",
        ok: result.ok,
        match: result.verdict?.match ?? null,
        reason: result.verdict?.reason ?? null,
        answeredBy: result.model ?? null,
        errorCode: result.errorCode ?? null,
        detail: result.ok ? null : result.detail,
      })
    );
    if (!result.ok) process.exitCode = 1;
  } else {
    const result = await judgePost({ filter: filter.filter, userMessage, timeoutMs: 180_000 });
    console.log(
      JSON.stringify({
        path: ai.office.host,
        reachable,
        filterVersion: filter.filter.version,
        ok: result.ok,
        verdict: result.verdict?.verdict ?? null,
        tier: result.verdict?.tier ?? null,
        reason: result.verdict?.reason ?? null,
        engine: result.verdict?.engine ?? null,
        rate: result.verdict?.rate ?? null,
        answeredBy: result.model ?? null,
        latencyMs: result.latencyMs,
        errorCode: result.errorCode ?? null,
        detail: result.ok ? null : result.detail,
      })
    );
    if (!result.ok) process.exitCode = 1;
  }
} catch (error) {
  console.error(`FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  await closeDb().catch(() => {});
}
