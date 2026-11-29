// The fake Discord control API (test only, no auth): /_fake/control/<op> over HTTP, and the same operations
// in-process as camelCase methods (control.message({...}), control.kick(), control.state(), ...).

import { createHash } from "node:crypto";
import { readJsonBody, sendJson } from "./http-util.mjs";
import { WorldError } from "./world.mjs";

/**
 * Create the control operations.
 * @param {{world: import("./world.mjs").World, gateway: object, auth: object, config: object, stats: object,
 *   log: object, resetStats: () => void}} params
 */
export function createControl({ world, gateway, auth, config, stats, log, resetStats }) {
  const asGateway = (record) => world.serializeMessage(record, { gateway: true });
  const asChannel = (channel) =>
    channel.guildId ? world.serializeGuildChannel(channel) : world.serializePrivateChannel(channel, { rest: true });
  const discordTime = (ms) => new Date(ms).toISOString().replace("Z", "000+00:00");

  const ops = {
    /**
     * Store a message and dispatch MESSAGE_CREATE (PASSIVE_UPDATE_V2 to sessions not subscribed to a lazy guild).
     * silent: true = it happened while the app was away (stored, nothing dispatched). A message in a closed DM reopens
     * it; reopenEvent: true also dispatches CHANNEL_CREATE first (default: only the MESSAGE_CREATE).
     */
    message(input = {}) {
      const target = world.getChannel(String(input.channelId));
      const wasArchived = target?.kind === "thread" && target.threadMeta.archived;
      const wasClosed = Boolean(target?.closed);
      const record = world.createMessage(input);
      if (input.silent === true) return { ...world.serializeMessage(record), _delivery: { delivered: 0, passive: 0, silent: true } };
      if (wasClosed && input.reopenEvent === true) {
        gateway.dispatch("CHANNEL_CREATE", world.serializePrivateChannel(target, { rest: true }), { kind: "channel" });
      }
      if (wasArchived) {
        const threadScope = { kind: "thread", channelId: target.id };
        gateway.dispatch("THREAD_UPDATE", world.serializeThread(target), threadScope);
      }
      const result = gateway.dispatch("MESSAGE_CREATE", asGateway(record), {
        kind: "message",
        channelId: record.channelId,
        passive: true,
      });
      return { ...world.serializeMessage(record), _delivery: result };
    },

    /**
     * A forum post / thread: THREAD_CREATE (newly_created, no first_message unless asked) + MESSAGE_CREATE(s).
     * silent: true = created while the app was away (or in a part of the server it was never told about): nothing is
     * dispatched, so the app first hears of the thread when a later message in it arrives.
     */
    thread(input = {}) {
      const { thread, starter, system } = world.createThread(input);
      if (input.silent === true) {
        return { thread: world.serializeThread(thread), starter: world.serializeMessage(starter), system: system ? world.serializeMessage(system) : null, _delivery: { silent: true } };
      }
      const created = { ...world.serializeThread(thread, { withMember: true }), newly_created: true };
      if (input.firstMessageInCreate === true) created.first_message = asGateway(starter);
      const scope = { kind: "thread", channelId: thread.id };
      const threadResult = gateway.dispatch("THREAD_CREATE", created, scope);
      if (system) {
        const systemScope = { kind: "message", channelId: system.channelId, passive: true };
        gateway.dispatch("MESSAGE_CREATE", asGateway(system), systemScope);
      }
      const starterResult = gateway.dispatch("MESSAGE_CREATE", asGateway(starter), {
        kind: "message",
        channelId: thread.id,
        passive: true,
      });
      return {
        thread: world.serializeThread(thread),
        starter: world.serializeMessage(starter),
        system: system ? world.serializeMessage(system) : null,
        _delivery: { thread: threadResult, starter: starterResult },
      };
    },

    /** Edit a message: MESSAGE_UPDATE with edited_timestamp (the whole message, like Discord's content edits). */
    update(input = {}) {
      const record = world.editMessage(String(input.channelId), String(input.messageId), input);
      if (input.silent !== true) gateway.dispatch("MESSAGE_UPDATE", asGateway(record), { kind: "message", channelId: record.channelId });
      return world.serializeMessage(record);
    },

    /** Close a DM (the X in the DM list, on another device): CHANNEL_DELETE of the private channel (silent: none). */
    dmClose(input = {}) {
      const channel = world.closeDm(String(input.channelId));
      const body = world.serializePrivateChannel(channel, { rest: true });
      if (input.silent !== true) gateway.dispatch("CHANNEL_DELETE", body, { kind: "channel" });
      return body;
    },

    /** Open a closed DM again: CHANNEL_CREATE (silent: none). */
    dmOpen(input = {}) {
      const channel = world.getChannel(String(input.channelId));
      world.reopenDm(String(input.channelId));
      const body = world.serializePrivateChannel(channel, { rest: true });
      if (input.silent !== true) gateway.dispatch("CHANNEL_CREATE", body, { kind: "channel" });
      return body;
    },

    /** The Direct Messages panel right now (ids + who), as the official client shows it. */
    dmPanel() {
      return world.dmPanel().map((c) => ({ id: c.id, type: c.type, name: c.name ?? null, recipientIds: [...c.recipientIds], lazy: Boolean(c.lazy) }));
    },

    /** Delete a message: MESSAGE_DELETE; it disappears from REST. */
    delete(input = {}) {
      const channel = world.getChannel(String(input.channelId));
      const record = world.deleteMessage(String(input.channelId), String(input.messageId));
      const d = { id: record.id, channel_id: record.channelId };
      if (channel?.guildId) d.guild_id = channel.guildId;
      // Delivered while the channel is still visible (the scope check runs before anything else changes).
      gateway.dispatch("MESSAGE_DELETE", d, { kind: "message", channelId: record.channelId });
      return d;
    },

    /** The account left / was removed from a guild: GUILD_DELETE without `unavailable`. */
    guildRemove(input = {}) {
      const guild = world.removeGuild(String(input.guildId));
      gateway.dispatch("GUILD_DELETE", { id: guild.id }, { kind: "guild" });
      return { id: guild.id };
    },

    /** Undo guildRemove: GUILD_CREATE with the full guild (READY shape). */
    guildAdd(input = {}) {
      const guild = world.guilds.get(String(input.guildId));
      if (!guild) throw new WorldError(404, { message: "Unknown Guild", code: 10004 });
      guild.removed = false;
      gateway.dispatch("GUILD_CREATE", world.readyGuild(guild), { kind: "guild" });
      return { id: guild.id };
    },

    /** Raw dispatch to every session. */
    emit(input = {}) {
      if (!input.t) throw new WorldError(400, { message: "t is required", code: 0 });
      return gateway.dispatch(String(input.t), input.d ?? {}, { kind: "raw" });
    },

    /** Close every gateway socket (resumable). code 1006 drops the TCP connection instead. */
    kick(input = {}) {
      const code = Number(input.code) || 4000;
      const valid = code === 1006 || code === 1000 || code === 1001 || code === 1011 || (code >= 3000 && code <= 4999);
      if (!valid) throw new WorldError(400, { message: "invalid close code", code: 0 });
      return { closed: gateway.kick(code) };
    },

    /** op 7 RECONNECT on every socket. */
    reconnect() {
      return { sent: gateway.reconnect() };
    },

    /** The next RESUME of any current session gets op 9 (d:false). */
    invalidateSessions() {
      return { invalidated: gateway.invalidateSessions() };
    },

    /** Revoke the token: sockets closed with 4004, REST 401, the shell redirects to /login. */
    expire() {
      auth.revoke();
      return { closed: gateway.expireAll() };
    },

    /** Runtime config: captcha, rateLimitEvery, attachmentTtlSec, latencyMs, heartbeatIntervalMs, sessionTtlMs,
     * bootDelayMs, liarBytesPerSec. */
    config(input = {}) {
      const num = (value, fallback, min) => Math.max(min, Number(value) || fallback);
      if (input.captcha !== undefined) config.captcha = Boolean(input.captcha);
      if (input.rateLimitEvery !== undefined) {
        config.rateLimitEvery = Math.floor(num(input.rateLimitEvery, 0, 0));
        stats.rateLimitCounter = 0;
      }
      if (input.attachmentTtlSec !== undefined) config.attachmentTtlSec = num(input.attachmentTtlSec, 86400, 1);
      if (input.latencyMs !== undefined) config.latencyMs = num(input.latencyMs, 0, 0);
      if (input.heartbeatIntervalMs !== undefined) {
        config.heartbeatIntervalMs = num(input.heartbeatIntervalMs, 41250, 1000);
      }
      if (input.sessionTtlMs !== undefined) config.sessionTtlMs = num(input.sessionTtlMs, 180000, 1000);
      if (input.bootDelayMs !== undefined) config.bootDelayMs = num(input.bootDelayMs, 0, 0);
      if (input.liarBytesPerSec !== undefined) config.liarBytesPerSec = num(input.liarBytesPerSec, 16777216, 1024);
      if (input.loginLanding !== undefined) {
        config.loginLanding =
          typeof input.loginLanding === "string" && /^\/[a-z0-9@/_-]*$/i.test(input.loginLanding) ? input.loginLanding : null;
      }
      if (input.landingGateway !== undefined) config.landingGateway = input.landingGateway !== false;
      if (input.mfa !== undefined) config.mfa = input.mfa === true;
      // the web client keeps a guild cache and sends its versions in IDENTIFY (READY then has partial guilds)
      if (input.guildCache !== undefined) config.guildCache = input.guildCache === true;
      return { ...config };
    },

    /** Start answering REST reads with an account / IP flag (see rest.mjs restrictedAnswer). */
    restrict(input = {}) {
      const modes = ["40001", "40002", "40003", "html403", "captcha", "forbidden", "html429"];
      const mode = String(input.mode ?? "40002");
      if (!modes.includes(mode)) throw new WorldError(400, { message: `mode must be one of ${modes.join(", ")}`, code: 0 });
      config.restrict = {
        mode,
        after: Math.max(0, Math.floor(Number(input.after) || 0)),
        match: ["all", "refresh"].includes(input.match) ? input.match : "reads",
        status: Number.isInteger(input.status) ? input.status : null,
        passed: 0,
        hits: 0,
        since: Date.now(),
      };
      return { ...config.restrict };
    },

    /** Partial outage: the gateway refuses every new socket (open ones are closed) while pages and REST answer. */
    gatewayDown(input = {}) {
      config.gatewayDown = input.down !== false;
      const closed = config.gatewayDown ? gateway.kick(1011) : 0;
      return { gatewayDown: config.gatewayDown, closed };
    },

    /** Stop the flag injection; returns how many requests got it. */
    unrestrict() {
      const was = config.restrict;
      config.restrict = null;
      return { hits: was?.hits ?? 0, mode: was?.mode ?? null };
    },

    /** Rebuild the world (same or new seed), revoke the token, drop every session, clear counters and the log. */
    reset(input = {}) {
      config.restrict = null;
      config.gatewayDown = false;
      auth.revoke();
      gateway.resetState();
      gateway.expireAll();
      const seed = input.seed !== undefined ? Number(input.seed) : world.seed;
      world.build(seed, input.baseTime ?? world.baseTime);
      resetStats();
      log.clear();
      return { seed: world.seed, baseTime: world.baseTime };
    },

    /** Issue a valid token without the login page (REST-only tests). */
    issueToken() {
      return { token: auth.issue(), userId: world.ids.me };
    },

    /** CHANNEL_CREATE for a guild channel, or a DM / group DM when recipientIds is given. silent: while the app is away. */
    channelCreate(input = {}) {
      const body = asChannel(world.createChannel(input));
      if (input.silent !== true) gateway.dispatch("CHANNEL_CREATE", body, { kind: "channel" });
      return body;
    },

    /** CHANNEL_UPDATE (silent: while the app is away). */
    channelUpdate(input = {}) {
      const channel = world.updateChannel({ ...input, channelId: String(input.channelId) });
      const body = world.serializeGuildChannel(channel);
      if (input.silent !== true) gateway.dispatch("CHANNEL_UPDATE", body, { kind: "channel" });
      return body;
    },

    /** CHANNEL_DELETE (silent: while the app is away; a later READY must tell it). */
    channelDelete(input = {}) {
      const channel = world.getChannel(String(input.channelId));
      const body = channel ? asChannel(channel) : null;
      world.deleteChannel(String(input.channelId));
      if (input.silent !== true) gateway.dispatch("CHANNEL_DELETE", body, { kind: "channel" });
      return body;
    },

    /** THREAD_UPDATE (archive / unarchive / lock / rename / retag). */
    threadUpdate(input = {}) {
      const thread = world.updateThread({ ...input, threadId: String(input.threadId) });
      const body = world.serializeThread(thread);
      gateway.dispatch("THREAD_UPDATE", body, { kind: "thread", channelId: thread.id });
      return body;
    },

    /** THREAD_DELETE. */
    threadDelete(input = {}) {
      const thread = world.getChannel(String(input.threadId));
      if (!thread || thread.kind !== "thread") throw new WorldError(404, { message: "Unknown Channel", code: 10003 });
      const body = { id: thread.id, guild_id: thread.guildId, parent_id: thread.parentId, type: thread.type };
      gateway.dispatch("THREAD_DELETE", body, { kind: "thread", channelId: thread.id });
      world.deleteThread(thread.id);
      return body;
    },

    /** THREAD_LIST_SYNC for a guild (optionally limited to some parent channels). */
    threadListSync(input = {}) {
      const guild = world.getGuild(String(input.guildId));
      if (!guild) throw new WorldError(404, { message: "Unknown Guild", code: 10004 });
      const parents = Array.isArray(input.channelIds) ? input.channelIds.map(String) : null;
      const active = world.activeThreads(guild);
      const threads = parents ? active.threads.filter((t) => parents.includes(t.parent_id)) : active.threads;
      const body = {
        guild_id: guild.id,
        threads,
        members: active.members.filter((m) => threads.some((t) => t.id === m.id)),
      };
      if (parents) body.channel_ids = parents;
      gateway.dispatch("THREAD_LIST_SYNC", body, { kind: "guild" });
      return body;
    },

    /** RELATIONSHIP_ADD (friend 1 / blocked 2 / incoming 3 / outgoing 4). */
    relationshipAdd(input = {}) {
      const rel = world.addRelationship(String(input.userId), Number(input.type) || 1);
      const body = {
        id: rel.userId,
        type: rel.type,
        nickname: null,
        since: discordTime(rel.since),
        user: world.serializeUser(world.getUser(rel.userId)),
        should_notify: false,
      };
      gateway.dispatch("RELATIONSHIP_ADD", body, { kind: "relationship" });
      return body;
    },

    /** RELATIONSHIP_REMOVE. */
    relationshipRemove(input = {}) {
      const rel = world.removeRelationship(String(input.userId));
      const body = { id: rel.userId, type: rel.type, nickname: null, since: discordTime(rel.since) };
      gateway.dispatch("RELATIONSHIP_REMOVE", body, { kind: "relationship" });
      return body;
    },

    /** Counters and gateway state. */
    state() {
      const gw = gateway.state();
      return {
        connections: gw.connections,
        connectionsTotal: stats.connectionsTotal,
        identifies: stats.identifies,
        resumes: stats.resumes,
        resumed: stats.resumed,
        readies: stats.readies,
        invalidSessions: stats.invalidSessions,
        replayed: stats.replayed,
        op37: { ...stats.op37 },
        opsReceived: { ...stats.opsReceived },
        sessionsSubscribed: gw.sessionsSubscribed,
        sessions: gw.sessions,
        closes: gw.closes,
        requestCount: stats.requestCount,
        rateLimited: stats.rateLimited,
        unauthorized: stats.unauthorized,
        logins: stats.logins,
        loginFailures: stats.loginFailures,
        captchaChallenges: stats.captchaChallenges,
        mfaChallenges: stats.mfaChallenges || 0,
        restricted: stats.restricted || 0,
        tokenValid: Boolean(auth.token),
        config: { ...config },
      };
    },

    /** The request log since a time (ms). */
    requests(input = {}) {
      return log.since(Number(input.since) || 0);
    },

    /** world.summary() */
    worldSummary() {
      return world.summary();
    },

    /** Ids of a channel's messages, oldest first. */
    messageIds(input = {}) {
      return world.messageIds(String(input.channelId));
    },

    /** An attachment's declared size, real size, content type and sha256 (to verify downloads). */
    attachmentInfo(input = {}) {
      const desc = world.attachment(String(input.id));
      if (!desc) throw new WorldError(404, { message: "Unknown Attachment", code: 0 });
      return {
        id: desc.id,
        channelId: desc.channelId,
        filename: desc.filename,
        mode: desc.mode,
        declaredSize: desc.size,
        contentType: desc.contentType,
        bytes: desc.bytes ? desc.bytes.length : null,
        sha256: desc.bytes ? createHash("sha256").update(desc.bytes).digest("hex") : null,
      };
    },
  };

  const GET_OPS = new Set(["state", "requests", "world-summary", "message-ids", "attachment-info", "dm-panel"]);
  const camel = (name) => name.replace(/-([a-z])/g, (_m, c) => c.toUpperCase());

  /**
   * Serve /_fake/control/<op>.
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:http").ServerResponse} res
   * @param {URL} url
   */
  async function handleHttp(req, res, url) {
    const name = url.pathname.slice("/_fake/control/".length).replace(/\/+$/, "");
    const key = camel(name);
    const op = Object.hasOwn(ops, key) ? ops[key] : null;
    if (typeof op !== "function") return sendJson(res, 404, { error: `unknown control op: ${name}` });
    const isGet = GET_OPS.has(name);
    if ((isGet && req.method !== "GET") || (!isGet && req.method !== "POST")) {
      return sendJson(res, 405, { error: `${name} needs ${isGet ? "GET" : "POST"}` });
    }
    try {
      const input = isGet ? Object.fromEntries(url.searchParams) : await readJsonBody(req);
      sendJson(res, 200, op(input));
    } catch (error) {
      if (error instanceof WorldError) sendJson(res, error.status, { error: error.body?.message, body: error.body });
      else sendJson(res, error?.status || 400, { error: String(error?.message || error) });
    }
  }

  return { ...ops, handleHttp };
}
