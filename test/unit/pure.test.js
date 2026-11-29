import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { hashPassword, passwordProblems, safeEqualText, verifyPassword } from "../../src/auth/password.js";
import { createLoginLimiter } from "../../src/auth/rate-limit.js";
import { compactMessage, systemLine } from "../../src/export/archive-format.js";
import { computeLeadFilterVersion, validateSeed } from "../../src/leads/filter-store.js";
import { classifyJudgeError, modelMatches, parseLeadFilterReply } from "../../src/leads/judge.js";
import { renderFilterUserMessage } from "../../src/leads/lead-filter-message.js";
import { buildOpportunityInput, postFromGateway } from "../../src/leads/opportunity-input.js";
import { scrub } from "../../src/log.js";
import { collectMessageMedia, isAllowedMediaUrl, isPrivateAddress, mediaUrlKey } from "../../src/media/media.js";
import { channelKind, snowflakeFromTime, snowflakeTime } from "../../src/store/discord-store.js";

describe("password", () => {
  it("hashes and verifies; wrong passwords and junk fail", async () => {
    const h = await hashPassword("correct horse battery staple");
    expect(h.startsWith("scrypt$")).toBe(true);
    expect(await verifyPassword("correct horse battery staple", h)).toBe(true);
    expect(await verifyPassword("correct horse battery stapl", h)).toBe(false);
    expect(await verifyPassword("x", "garbage")).toBe(false);
    expect(await hashPassword("same-password-123")).not.toBe(await hashPassword("same-password-123"));
  });
  it("password rules", () => {
    expect(passwordProblems("short", { minLength: 12 })).toContain("min_length_12");
    expect(passwordProblems("victor-is-great-123", { minLength: 12, username: "victor" })).toContain("contains_username");
    expect(passwordProblems("aaaaaaaaaaaaaa", { minLength: 12 })).toContain("one_repeated_character");
    expect(passwordProblems("a fine long passphrase", { minLength: 12 })).toEqual([]);
    expect(safeEqualText("a", "a")).toBe(true);
    expect(safeEqualText("a", "b")).toBe(false);
  });
});

describe("login rate limit", () => {
  it("reserves attempts synchronously, locks an IP after N failures, doubles the lock, frees on success", () => {
    let t = 1_000_000;
    const lim = createLoginLimiter({ ipFailures: 3, ipWindowMs: 60_000, globalPerHour: 10, now: () => t });
    // a parallel burst: only 3 reservations pass before any failure is recorded
    const burst = Array.from({ length: 10 }, () => lim.check("1.1.1.1").ok);
    expect(burst.filter(Boolean)).toHaveLength(3);
    for (let i = 0; i < 3; i += 1) lim.fail("1.1.1.1");
    expect(lim.check("1.1.1.1").ok).toBe(false);
    expect(lim.check("2.2.2.2").ok).toBe(true);
    lim.release("2.2.2.2");
    t += 61_000;
    for (let i = 0; i < 3; i += 1) {
      expect(lim.check("1.1.1.1").ok).toBe(true);
      lim.fail("1.1.1.1");
    }
    expect(lim.check("1.1.1.1").retryAfterSec).toBe(120); // doubled
    t += 121_000;
    expect(lim.check("1.1.1.1").ok).toBe(true);
    lim.succeed("1.1.1.1");
    expect(lim.check("1.1.1.1").ok).toBe(true);
  });
  it("a distributed guess slows logins down but never locks the owner out", () => {
    let t = 1_000_000;
    const lim = createLoginLimiter({ ipFailures: 3, ipWindowMs: 60_000, globalPerHour: 10, slowdownMs: 2000, now: () => t });
    for (let i = 0; i < 11; i += 1) {
      lim.check(`9.9.9.${i}`);
      lim.fail(`9.9.9.${i}`);
    }
    expect(lim.check("3.3.3.3").ok).toBe(true);
    expect(lim.slowdownMs()).toBe(2000);
    t += 3_600_001;
    expect(lim.slowdownMs()).toBe(0);
  });
  it("caps concurrent password checks", async () => {
    const lim = createLoginLimiter({ maxConcurrent: 2 });
    let active = 0;
    let peak = 0;
    const job = () => lim.withSlot(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
    });
    await Promise.all(Array.from({ length: 8 }, job));
    expect(peak).toBe(2);
  });
});

describe("THE lead filter: vendored contract v2", () => {
  const vectors = JSON.parse(fs.readFileSync(new URL("../fixtures/template_vectors.json", import.meta.url), "utf8"));
  it(`matches all ${vectors.cases.length} byte-exact Truck vectors`, () => {
    for (const c of vectors.cases) expect(renderFilterUserMessage(c.input), c.name).toBe(c.expected);
  });
  it("the bundled seed is a valid copy of THE filter (version = hash of its fields, model default, effort medium)", () => {
    const text = fs.readFileSync(new URL("../../seed/lead_filter_seed.json", import.meta.url), "utf8");
    const seed = validateSeed(text);
    expect(seed.ok).toBe(true);
    expect(seed.version).toMatch(/^[0-9a-f]{16}$/); // 2026-11-20: jala's live f1869ae8dfabd20f (merged-2.4.2-keep-ember)
    expect(seed.value.model).toBe("default");
    expect(seed.value.effort).toBe("medium");
    expect(computeLeadFilterVersion(seed.value)).toBe(seed.version);
    expect(validateSeed({ ...seed.value, text: `${seed.value.text} ` }).error).toBe("seed_version_mismatch");
  });
  it("builds the body from text + embeds + forwards + file names", () => {
    const input = buildOpportunityInput(
      postFromGateway({
        content: "Posted by <@1>",
        embeds: [{ title: "Unity dev wanted", description: "Paid $500", fields: [{ name: "Engine", value: "Unity" }] }],
        attachments: [{ filename: "brief.pdf" }],
        author: { id: "9", bot: true },
      })
    );
    expect(input.body).toBe("Posted by <@1>\n\nUnity dev wanted\n\nPaid $500\n\nEngine: Unity\n\nbrief.pdf");
    expect(input.authorIsBot).toBe(true);
  });
  it("parses replies strictly", () => {
    const schema = JSON.parse(fs.readFileSync(new URL("../../seed/lead_filter_seed.json", import.meta.url), "utf8")).output_schema;
    const good = { verdict: "approved", tier: 2, reason: "ok", rev_share: false, non_dev: false, low_confidence: false, rate: "Unknown", engine: "Unity", work_summary: "x", nsfw: false };
    expect(parseLeadFilterReply(JSON.stringify(good), schema).ok).toBe(true);
    expect(parseLeadFilterReply("```json\n{}\n```", schema).ok).toBe(false);
    expect(parseLeadFilterReply(JSON.stringify({ ...good, extra: 1 }), schema).errorCode).toBe("schema_violation");
    expect(parseLeadFilterReply(JSON.stringify({ ...good, reason: "x".repeat(900) }), schema).verdict.reason.length).toBe(500);
    expect(modelMatches("gpt-5.6-sol-20261101", "gpt-5.6-sol")).toBe(true);
    expect(modelMatches("gpt-5.6-sol-lite", "gpt-5.6-sol")).toBe(false);
    expect(classifyJudgeError({ status: 429 })).toBe("rate_limited");
    expect(classifyJudgeError(new Error("ai_not_configured"))).toBe("ai_not_configured");
  });
});

describe("media rules", () => {
  const DISCORD_HOSTS = ["cdn.discordapp.com", "media.discordapp.net", "images-ext-*.discordapp.net"];
  it("allows only Discord CDN hosts over https", () => {
    expect(isAllowedMediaUrl("https://cdn.discordapp.com/attachments/1/2/a.png?ex=1", { allowHttp: false, hosts: DISCORD_HOSTS })).toBe(true);
    expect(isAllowedMediaUrl("https://images-ext-1.discordapp.net/external/x/y.png", { allowHttp: false, hosts: DISCORD_HOSTS })).toBe(true);
    expect(isAllowedMediaUrl("http://cdn.discordapp.com/x.png", { allowHttp: false, hosts: DISCORD_HOSTS })).toBe(false);
    expect(isAllowedMediaUrl("https://evil.example/x.png", { allowHttp: false, hosts: DISCORD_HOSTS })).toBe(false);
    expect(isAllowedMediaUrl("https://cdn.discordapp.com.evil.example/x.png", { allowHttp: false, hosts: DISCORD_HOSTS })).toBe(false);
    expect(isAllowedMediaUrl("https://user:pw@cdn.discordapp.com/x.png", { allowHttp: false, hosts: DISCORD_HOSTS })).toBe(false);
    expect(isAllowedMediaUrl("http://169.254.169.254/latest/meta-data/", { allowHttp: true, hosts: DISCORD_HOSTS })).toBe(false);
    expect(isAllowedMediaUrl("javascript:alert(1)", { allowHttp: true, hosts: DISCORD_HOSTS })).toBe(false);
  });
  it("private address detection", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.5.4", "192.168.1.1", "169.254.169.254", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "100.64.0.1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["162.159.128.233", "8.8.8.8", "2606:4700::6810:1"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });
  it("url keys drop the signature; message media covers attachments, embeds, forwards, stickers, emoji, avatars", () => {
    expect(mediaUrlKey("https://cdn.discordapp.com/attachments/1/2/a.png?ex=aa&is=bb&hm=cc")).toBe("https://cdn.discordapp.com/attachments/1/2/a.png");
    const items = collectMessageMedia({
      id: "10",
      channel_id: "20",
      content: "hi <:wave:123456> <a:dance:654321>",
      author: { id: "30", avatar: "abcdef0123456789abcdef0123456789" },
      attachments: [{ url: "https://cdn.discordapp.com/attachments/20/1/a.png?ex=1", filename: "a.png", size: 5 }],
      embeds: [{ image: { url: "https://x.com/i.png", proxy_url: "https://images-ext-1.discordapp.net/external/i.png" } }],
      message_snapshots: [{ message: { attachments: [{ url: "https://cdn.discordapp.com/attachments/9/9/f.pdf" }] } }],
      sticker_items: [{ id: "777", name: "s", format_type: 1 }],
      reactions: [{ emoji: { id: "888", name: "c" } }],
    });
    const kinds = items.map((i) => i.kind).sort();
    expect(kinds).toEqual(["attachment", "attachment", "avatar", "embed", "emoji", "emoji", "emoji", "sticker"]);
  });
});

describe("archive format", () => {
  const media = new Map([
    ["https://cdn.discordapp.com/attachments/1/2/a.png", { path: `media/ab/${"ab".repeat(32)}.png`, status: "done" }],
    ["https://cdn.discordapp.com/attachments/1/3/big.zip", { path: null, status: "too_large" }],
  ]);
  it("maps a reply with attachments, a skipped file, reactions, a poll and a forward", () => {
    const out = compactMessage(
      {
        id: "5",
        type: 19,
        timestamp: "2026-01-01T00:00:00Z",
        edited_timestamp: "2026-01-01T01:00:00Z",
        content: "hello",
        author: { id: "7", global_name: "Budi" },
        message_reference: { type: 0, message_id: "4", channel_id: "1" },
        referenced_message: null,
        attachments: [
          { url: "https://cdn.discordapp.com/attachments/1/2/a.png?ex=1", filename: "SPOILER_a.png", size: 10, content_type: "image/png" },
          { url: "https://cdn.discordapp.com/attachments/1/3/big.zip?ex=1", filename: "big.zip", size: 90_000_000 },
        ],
        reactions: [{ emoji: { name: "👍" }, count: 2, me: true }],
        poll: { question: { text: "Q?" }, answers: [{ answer_id: 1, poll_media: { text: "A" } }], results: { answer_counts: [{ id: 1, count: 3 }] } },
      },
      { media }
    );
    expect(out).toMatchObject({ id: "5", a: "7", an: "Budi", c: "hello", ref: { id: "4", missing: true }, ed: "2026-01-01T01:00:00.000Z" });
    expect(out.at[0]).toMatchObject({ n: "SPOILER_a.png", p: media.get("https://cdn.discordapp.com/attachments/1/2/a.png").path, sp: true });
    expect(out.at[1]).toMatchObject({ n: "big.zip", sk: "too_large" });
    expect(out.at[1].p).toBeUndefined();
    expect(out.re[0]).toMatchObject({ e: "👍", c: 2, me: true });
    expect(out.poll).toEqual({ q: "Q?", ans: [{ t: "A", c: 3 }] });
    const fw = compactMessage({ id: "6", type: 0, timestamp: "2026-01-01T00:00:00Z", author: { id: "7" }, message_reference: { type: 1, channel_id: "9" }, message_snapshots: [{ message: { content: "fwd", attachments: [], embeds: [] } }] }, { media });
    expect(fw.fw[0]).toMatchObject({ c: "fwd", ch: "9" });
    expect(fw.ref).toBeUndefined();
  });
  it("system lines and never a media path outside the media regex", () => {
    expect(systemLine({ type: 7 }, "Budi")).toBe("Budi bergabung ke server.");
    const evil = new Map([["https://cdn.discordapp.com/attachments/1/2/a.png", { path: "../../etc/passwd", status: "done" }]]);
    const out = compactMessage({ id: "1", type: 0, author: { id: "1" }, attachments: [{ url: "https://cdn.discordapp.com/attachments/1/2/a.png", filename: "a.png" }] }, { media: evil });
    expect(out.at[0].p).toBeUndefined();
  });
});

describe("misc", () => {
  it("snowflakes and channel kinds", () => {
    const id = snowflakeFromTime("2026-01-01T00:00:00Z");
    expect(snowflakeTime(id)).toBe("2026-01-01T00:00:00.000Z");
    expect(channelKind(1)).toBe("dm");
    expect(channelKind(3)).toBe("group_dm");
    expect(channelKind(11)).toBe("thread");
    expect(channelKind(15)).toBe("guild");
  });
  it("the logger redacts secrets", () => {
    const out = scrub({ token: "abc", nested: { Authorization: "x", apiKey: "k", ok: 1 }, password: "p" });
    expect(out).toEqual({ token: "[redacted]", nested: { Authorization: "[redacted]", apiKey: "[redacted]", ok: 1 }, password: "[redacted]" });
  });
});
