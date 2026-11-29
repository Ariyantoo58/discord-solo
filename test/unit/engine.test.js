import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  createGatewayDecoder,
  extractGatewayAuthToken,
  hasZlibSyncSuffix,
  normalizeDiscordToken,
  outboundSubscriptionGuilds,
} from "../../src/engine/gateway-decoder.js";
import { gatewayCompression, isDiscordGatewayWsUrl } from "../../src/engine/gateway-url.js";
import { canReadHistory, PERMS } from "../../src/engine/permissions.js";
import { buildApiPath, ReaderError } from "../../src/engine/reader.js";
import { validateEvents } from "../../src/engine/screencast.js";

function compressAll(kind, messages) {
  const comp = kind === "zlib-stream" ? zlib.createDeflate() : zlib.createZstdCompress();
  const frames = [];
  return messages
    .reduce(
      (p, m) =>
        p.then(
          () =>
            new Promise((resolve) => {
              const chunks = [];
              const on = (c) => chunks.push(c);
              comp.on("data", on);
              comp.write(JSON.stringify(m));
              comp.flush(kind === "zlib-stream" ? zlib.constants.Z_SYNC_FLUSH : zlib.constants.ZSTD_e_flush, () => {
                comp.removeListener("data", on);
                frames.push(Buffer.concat(chunks));
                resolve();
              });
            })
        ),
      Promise.resolve()
    )
    .then(() => frames);
}

describe("gateway decoder", () => {
  const messages = [
    { op: 10, d: { heartbeat_interval: 41250 } },
    { op: 0, t: "READY", s: 1, d: { user: { id: "1" }, pad: "é😀".repeat(50_000) } },
    { op: 11 },
    { op: 0, t: "MESSAGE_CREATE", s: 2, d: { id: "5", content: "hi" } },
  ];

  for (const kind of ["zlib-stream", "zstd-stream"]) {
    it(`decodes ${kind}, including a message split over two frames`, async () => {
      const frames = await compressAll(kind, messages);
      const got = [];
      const errors = [];
      const dec = createGatewayDecoder(kind, { onMessage: (m) => got.push(m), onError: (e) => errors.push(e) });
      for (const f of frames) {
        if (kind === "zlib-stream" && f.length > 2000) {
          dec.write({ opcode: 2, payload: f.subarray(0, 1000) });
          dec.write({ opcode: 2, payload: f.subarray(1000) });
        } else {
          dec.write({ opcode: 2, payload: f });
        }
      }
      await new Promise((r) => setTimeout(r, 100));
      expect(errors).toEqual([]);
      expect(got.map((m) => m.t ?? m.op)).toEqual([10, "READY", 11, "MESSAGE_CREATE"]);
      expect(got[1].d.pad.length).toBe(messages[1].d.pad.length);
      dec.close();
    });
  }

  it("decodes plain JSON text frames and ignores close frames", () => {
    const got = [];
    const dec = createGatewayDecoder(null, { onMessage: (m) => got.push(m) });
    dec.write({ opcode: 1, payload: JSON.stringify({ op: 0, t: "READY", d: {} }) });
    dec.write({ opcode: 8, payload: "" });
    expect(got).toHaveLength(1);
  });

  it("reports a corrupt zlib stream instead of throwing", async () => {
    const errors = [];
    const dec = createGatewayDecoder("zlib-stream", { onMessage: () => {}, onError: (e) => errors.push(e) });
    dec.write({ opcode: 2, payload: Buffer.from([1, 2, 3, 4, 0, 0, 0xff, 0xff]) });
    await new Promise((r) => setTimeout(r, 50));
    expect(errors.length).toBeGreaterThan(0);
  });

  it("suffix check", () => {
    expect(hasZlibSyncSuffix(Buffer.from([9, 0, 0, 0xff, 0xff]))).toBe(true);
    expect(hasZlibSyncSuffix(Buffer.from([0, 0, 0xff]))).toBe(false);
  });

  it("captures the token from IDENTIFY / RESUME text frames only", () => {
    expect(extractGatewayAuthToken({ payload: JSON.stringify({ op: 2, d: { token: "abc.def" } }) })).toEqual({ token: "abc.def", op: 2 });
    expect(extractGatewayAuthToken({ payload: JSON.stringify({ op: 6, d: { token: '"q"' } }) })?.token).toBe("q");
    expect(extractGatewayAuthToken({ payload: JSON.stringify({ op: 1, d: 5 }) })).toBeNull();
    expect(extractGatewayAuthToken({ payload: "not json" })).toBeNull();
    expect(normalizeDiscordToken('  "tok"  ')).toBe("tok");
  });

  it("reads op 37 subscriptions", () => {
    expect(outboundSubscriptionGuilds({ payload: JSON.stringify({ op: 37, d: { subscriptions: { 11: {}, 22: {} } } }) })).toEqual(["11", "22"]);
    expect(outboundSubscriptionGuilds({ payload: JSON.stringify({ op: 2, d: {} }) })).toEqual([]);
  });
});

describe("gateway url", () => {
  const hosts = ["gateway.discord.gg", "gateway-*.discord.gg", "127.0.0.1:18620"];
  it("accepts gateway hosts and the configured fake", () => {
    expect(isDiscordGatewayWsUrl("wss://gateway.discord.gg/?v=9&encoding=json&compress=zlib-stream", hosts)).toBe(true);
    expect(isDiscordGatewayWsUrl("wss://gateway-us-east1-b.discord.gg/?v=9", hosts)).toBe(true);
    expect(isDiscordGatewayWsUrl("ws://127.0.0.1:18620/gateway/?v=9", hosts)).toBe(true);
  });
  it("refuses the QR login socket, other hosts and lookalikes", () => {
    expect(isDiscordGatewayWsUrl("wss://remote-auth-gateway.discord.gg/?v=2", hosts)).toBe(false);
    expect(isDiscordGatewayWsUrl("wss://gateway.discord.gg.evil.com/", hosts)).toBe(false);
    expect(isDiscordGatewayWsUrl("wss://evilgateway-x.discord.gg.attacker.net/", hosts)).toBe(false);
    expect(isDiscordGatewayWsUrl("ws://127.0.0.1:9999/", hosts)).toBe(false);
    expect(isDiscordGatewayWsUrl("https://gateway.discord.gg/", hosts)).toBe(false);
  });
  it("reads the compression", () => {
    expect(gatewayCompression("wss://x/?compress=zstd-stream")).toBe("zstd-stream");
    expect(gatewayCompression("wss://x/?v=9")).toBeNull();
  });
});

describe("reader allowlist (read-only by construction)", () => {
  it("builds allowed GET paths", () => {
    expect(buildApiPath("/channels/123/messages", { limit: 100, after: "0" })).toBe("/api/v9/channels/123/messages?limit=100&after=0");
    expect(buildApiPath("/channels/1/threads/search", { archived: "true", offset: 25 })).toContain("threads/search?archived=true&offset=25");
    expect(buildApiPath("/users/@me")).toBe("/api/v9/users/@me");
  });
  it("refuses everything that could write or is not on the list", () => {
    for (const bad of [
      "/channels/1/messages/2/reactions/x/@me",
      "/channels/1/typing",
      "/users/@me/channels/../guilds",
      "/channels/1/messages/../../users",
      "/auth/login",
      "/interactions",
      "https://evil.com/x",
      "/channels/abc/messages",
    ]) {
      expect(() => buildApiPath(bad)).toThrow(ReaderError);
    }
    expect(() => buildApiPath("/channels/1/messages", { content: "x" })).toThrow(/query_not_allowed/);
    expect(() => buildApiPath("/channels/1/messages", { before: "1&x=2" })).toThrow(/query_value_invalid/);
  });
});

describe("permissions", () => {
  const guild = {
    id: "100",
    owner_id: "999",
    roles: [
      { id: "100", permissions: String(PERMS.VIEW_CHANNEL | PERMS.READ_MESSAGE_HISTORY) },
      { id: "200", permissions: "0" },
      { id: "300", permissions: String(PERMS.ADMINISTRATOR) },
    ],
  };
  it("@everyone can read by default", () => {
    expect(canReadHistory({ guild, channel: { permission_overwrites: [] }, memberRoleIds: [], userId: "5" })).toBe("yes");
  });
  it("an @everyone deny hides the channel; a role allow restores it; a member deny wins", () => {
    const deny = { id: "100", type: 0, allow: "0", deny: String(PERMS.VIEW_CHANNEL) };
    expect(canReadHistory({ guild, channel: { permission_overwrites: [deny] }, memberRoleIds: [], userId: "5" })).toBe("no");
    const roleAllow = { id: "200", type: 0, allow: String(PERMS.VIEW_CHANNEL), deny: "0" };
    expect(canReadHistory({ guild, channel: { permission_overwrites: [deny, roleAllow] }, memberRoleIds: ["200"], userId: "5" })).toBe("yes");
    const memberDeny = { id: "5", type: 1, allow: "0", deny: String(PERMS.VIEW_CHANNEL) };
    expect(canReadHistory({ guild, channel: { permission_overwrites: [deny, roleAllow, memberDeny] }, memberRoleIds: ["200"], userId: "5" })).toBe("no");
  });
  it("administrator and owner see everything; missing data is unknown", () => {
    const deny = { id: "100", type: 0, allow: "0", deny: String(PERMS.VIEW_CHANNEL) };
    expect(canReadHistory({ guild, channel: { permission_overwrites: [deny] }, memberRoleIds: ["300"], userId: "5" })).toBe("yes");
    expect(canReadHistory({ guild, channel: { permission_overwrites: [deny] }, memberRoleIds: [], userId: "999" })).toBe("yes");
    expect(canReadHistory({ guild: { id: "1" }, channel: {}, memberRoleIds: [], userId: "5" })).toBe("unknown");
  });
});

describe("screencast input validation", () => {
  it("accepts normal input and refuses junk", () => {
    expect(() => validateEvents([{ type: "down", x: 0.5, y: 0.5, t: 1 }, { type: "up", x: 0.5, y: 0.5, t: 2 }])).not.toThrow();
    expect(() => validateEvents([])).toThrow();
    expect(() => validateEvents([{ type: "eval", t: 1 }])).toThrow(/unsupported_event_type/);
    expect(() => validateEvents(Array.from({ length: 201 }, (_, i) => ({ type: "move", x: 0, y: 0, t: i })))).toThrow(/too_many_events/);
    expect(() => validateEvents([{ type: "move", x: 5, y: 0, t: 1 }])).toThrow(/coordinate_out_of_range/);
    expect(() => validateEvents([{ type: "text", text: "x".repeat(3000), t: 1 }])).toThrow(/text_too_long/);
    expect(() => validateEvents([{ type: "key", key: "x".repeat(40), t: 1 }])).toThrow(/invalid_key/);
    expect(() => validateEvents([{ type: "move", x: 0, y: 0, t: 0 }, { type: "move", x: 0, y: 0, t: 40_000 }])).toThrow(/gesture_too_long/);
  });
});
