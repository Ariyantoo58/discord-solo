// The fake Discord gateway (test only), at /gateway on the same port as the HTTP server.
//
// Framing: with `compress=zlib-stream` every server -> client message is ONE binary WebSocket message produced by a
// per-connection zlib deflate stream: write the JSON, flush with Z_SYNC_FLUSH, send exactly the bytes produced (they
// end with 00 00 ff ff). Without `compress` messages are plain JSON text frames.
//
// Protocol: HELLO (op 10) -> IDENTIFY (op 2) -> READY + READY_SUPPLEMENTAL, or RESUME (op 6) -> replay + RESUMED,
// or INVALID_SESSION (op 9, d:false). Heartbeat op 1 -> ACK op 11. op 37 (and the older op 14) subscribe a guild.
// Live events reach a LARGE guild's channels only through a session that subscribed to it; an unsubscribed session
// gets PASSIVE_UPDATE_V2 for a new message instead.

import { randomBytes } from "node:crypto";
import zlib from "node:zlib";
import { WebSocketServer } from "ws";
import { LAZY_GUILD_MEMBERS } from "./constants.mjs";

const REPLAY_LIMIT = 500;
const CLOSE_REASONS = {
  4000: "Unknown error.",
  4001: "Unknown opcode.",
  4002: "Error while decoding payload.",
  4003: "Not authenticated.",
  4004: "Authentication failed.",
  4005: "Already authenticated.",
  4007: "Invalid seq.",
  4009: "Session timed out.",
};

const normalizeToken = (raw) => {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === "string") return parsed.trim();
  } catch {
    // not JSON-encoded
  }
  return trimmed.replace(/^"|"$/g, "");
};

/** One WebSocket connection with its own deflate context and an ordered send queue. */
class Connection {
  constructor(ws, { compress, id }) {
    this.ws = ws;
    this.id = id;
    this.compress = compress;
    this.session = null;
    this.closed = false;
    this.queue = Promise.resolve();
    this.pending = [];
    this.openedAt = Date.now();
    if (compress === "zlib-stream") {
      this.deflate = zlib.createDeflate({ chunkSize: 64 * 1024 });
      this.deflate.on("data", (chunk) => this.pending.push(chunk));
      this.deflate.on("error", () => this.ws.terminate());
    }
  }

  /** Queue one gateway message. */
  send(message) {
    const json = JSON.stringify(message);
    this.queue = this.queue.then(
      () =>
        new Promise((resolve) => {
          if (this.closed || this.ws.readyState !== this.ws.OPEN) return resolve();
          if (!this.deflate) {
            this.ws.send(json, () => resolve());
            return;
          }
          this.deflate.write(json);
          this.deflate.flush(zlib.constants.Z_SYNC_FLUSH, () => {
            const out = Buffer.concat(this.pending);
            this.pending = [];
            if (this.closed || this.ws.readyState !== this.ws.OPEN) return resolve();
            this.ws.send(out, { binary: true }, () => resolve());
          });
        })
    );
    return this.queue;
  }

  /** Close with a gateway close code (waits for queued messages first). */
  close(code, reason = CLOSE_REASONS[code] || "") {
    return this.queue.then(() => {
      if (this.ws.readyState === this.ws.OPEN || this.ws.readyState === this.ws.CONNECTING) this.ws.close(code, reason);
    });
  }

  /** Release the deflate context. */
  dispose() {
    this.closed = true;
    if (this.deflate) {
      this.deflate.removeAllListeners("data");
      this.deflate.on("error", () => {});
      this.deflate.end();
      this.deflate = null;
    }
  }
}

/**
 * Create the gateway.
 * @param {{world: import("./world.mjs").World, auth: object, config: object, stats: object,
 *   gatewayUrlFor: (req: import("node:http").IncomingMessage) => string, log: object}} params
 */
export function createGateway({ world, auth, config, stats, gatewayUrlFor, log }) {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1024 * 1024 });
  const connections = new Set();
  const sessions = new Map();
  const closes = [];
  let nextConnectionId = 1;

  const recordClose = (conn, code, reason, by) => {
    conn.closeLogged = true;
    closes.push({ at: Date.now(), connectionId: conn.id, sessionId: conn.session?.id || null, code, reason, by });
    if (closes.length > 200) closes.shift();
  };

  /** Forget a session for good (a RESUME of it gets op 9). */
  const dropSession = (session) => {
    if (!session) return;
    session.invalid = true;
    clearTimeout(session.expireTimer);
    sessions.delete(session.id);
  };

  const scheduleExpiry = (session) => {
    clearTimeout(session.expireTimer);
    session.expireTimer = setTimeout(() => {
      if (!session.connection) {
        sessions.delete(session.id);
        session.expired = true;
      }
    }, config.sessionTtlMs);
    session.expireTimer.unref?.();
  };

  /** Unbind a session from its socket (it stays resumable until it expires). */
  const detach = (conn) => {
    const session = conn.session;
    if (session && session.connection === conn) {
      session.connection = null;
      session.closedAt = Date.now();
      scheduleExpiry(session);
    }
  };

  /** Queue a dispatch (op 0) for a session; buffered for RESUME, sent now when the session has a socket. */
  const pushDispatch = (session, t, d) => {
    session.seq += 1;
    const frame = { t, s: session.seq, op: 0, d };
    session.buffer.push(frame);
    if (session.buffer.length > REPLAY_LIMIT) session.buffer.shift();
    if (session.connection) session.connection.send(frame);
    return frame;
  };

  const sendOp = (conn, op, d = null) => conn.send({ t: null, s: null, op, d });

  function identify(conn, d, raw) {
    if (conn.session) return closeWith(conn, 4005);
    const token = normalizeToken(d?.token);
    if (!auth.isValid(token)) return closeWith(conn, 4004);
    stats.identifies += 1;
    const session = {
      id: randomBytes(16).toString("hex"),
      userId: world.ids.me,
      token,
      seq: 0,
      buffer: [],
      subscriptions: new Set(),
      connection: conn,
      closedAt: null,
      expireTimer: null,
      invalid: false,
      expired: false,
      createdAt: Date.now(),
      identify: { capabilities: d?.capabilities ?? null, properties: d?.properties ?? null, raw: raw.length },
    };
    sessions.set(session.id, session);
    conn.session = session;
    // A client with a guild cache sends its cached guild versions: those guilds come back in data_mode "partial".
    const guildVersions = d?.client_state?.guild_versions && typeof d.client_state.guild_versions === "object" ? d.client_state.guild_versions : null;
    pushDispatch(session, "READY", world.buildReady({ sessionId: session.id, resumeGatewayUrl: conn.resumeUrl, guildVersions }));
    stats.readies += 1;
    pushDispatch(session, "READY_SUPPLEMENTAL", world.buildReadySupplemental());
  }

  function resume(conn, d) {
    stats.resumes += 1;
    if (conn.session) return closeWith(conn, 4005);
    const token = normalizeToken(d?.token);
    if (!auth.isValid(token)) return closeWith(conn, 4004);
    const session = sessions.get(String(d?.session_id || ""));
    const seq = Number.isInteger(d?.seq) ? d.seq : Number(d?.seq) || 0;
    const missed = session ? session.buffer.filter((f) => f.s > seq) : [];
    const gap = session && seq < session.seq && (!missed.length || missed[0].s !== seq + 1);
    if (!session || session.invalid || session.expired || seq > session.seq || gap) {
      stats.invalidSessions += 1;
      sendOp(conn, 9, false);
      return;
    }
    if (session.connection && session.connection !== conn) {
      const old = session.connection;
      recordClose(old, 4000, "Session resumed elsewhere.", "server");
      old.session = null;
      old.close(4000, "Session resumed elsewhere.");
    }
    clearTimeout(session.expireTimer);
    session.connection = conn;
    session.closedAt = null;
    session.token = token;
    conn.session = session;
    for (const frame of missed) conn.send(frame);
    stats.replayed += missed.length;
    pushDispatch(session, "RESUMED", { _trace: ['["gateway-prd-fake-1",{"micros":500}]'] });
    stats.resumed += 1;
  }

  function subscribe(conn, guildIds) {
    if (!conn.session) return closeWith(conn, 4003);
    for (const guildId of guildIds) {
      if (!/^\d+$/.test(guildId)) continue;
      conn.session.subscriptions.add(guildId);
      stats.op37[guildId] = (stats.op37[guildId] || 0) + 1;
    }
  }

  function closeWith(conn, code) {
    recordClose(conn, code, CLOSE_REASONS[code] || "", "server");
    detach(conn);
    if (code === 4004) dropSession(conn.session);
    conn.close(code);
  }

  function onMessage(conn, data, isBinary) {
    const raw = isBinary ? Buffer.from(data).toString("utf8") : data.toString();
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return closeWith(conn, 4002);
    }
    stats.opsReceived[payload?.op] = (stats.opsReceived[payload?.op] || 0) + 1;
    switch (payload?.op) {
      case 1:
        sendOp(conn, 11, null);
        break;
      case 2:
        identify(conn, payload.d, raw);
        break;
      case 6:
        resume(conn, payload.d);
        break;
      case 37:
        subscribe(conn, Object.keys(payload.d?.subscriptions || {}));
        break;
      case 14:
        if (payload.d?.guild_id) subscribe(conn, [String(payload.d.guild_id)]);
        break;
      default:
        // Presence, voice, member requests...: accepted and ignored.
        if (!conn.session && payload?.op !== 4 && payload?.op !== 3) closeWith(conn, 4003);
    }
  }

  /**
   * Accept a WebSocket upgrade on /gateway. Returns false for any other path.
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:stream").Duplex} socket
   * @param {Buffer} head
   */
  function handleUpgrade(req, socket, head) {
    const url = new URL(req.url, "http://fake.invalid");
    if (url.pathname !== "/gateway" && url.pathname !== "/gateway/") return false;
    const entry = log.begin(req, url, "gateway");
    if (config.gatewayDown) {
      // A partial outage: the site answers, the gateway does not (control op gateway-down).
      entry.status = 503;
      socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return true;
    }
    const compress = url.searchParams.get("compress");
    if (compress && compress !== "zlib-stream") {
      entry.status = 400;
      socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return true;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      entry.status = 101;
      const conn = new Connection(ws, { compress: compress || null, id: nextConnectionId++ });
      conn.resumeUrl = gatewayUrlFor(req);
      connections.add(conn);
      stats.connectionsTotal += 1;
      ws.on("message", (data, isBinary) => onMessage(conn, data, isBinary));
      ws.on("close", (code, reason) => {
        if (!conn.closeLogged) {
          recordClose(conn, code, String(reason || ""), "client");
          // Like Discord: a client that closes with 1000 / 1001 ends its session (no RESUME afterwards).
          if ((code === 1000 || code === 1001) && conn.session?.connection === conn) dropSession(conn.session);
        }
        detach(conn);
        connections.delete(conn);
        conn.dispose();
      });
      ws.on("error", () => {});
      const trace = ['["gateway-prd-fake-1",{"micros":0}]'];
      sendOp(conn, 10, { heartbeat_interval: config.heartbeatIntervalMs, _trace: trace });
    });
    return true;
  }

  /**
   * Who gets an event, given what it touches.
   * @returns {"deliver"|"passive"|"skip"}
   */
  function decide(session, scope) {
    if (!scope || (scope.kind !== "message" && scope.kind !== "thread")) return "deliver";
    const channel = world.channels.get(scope.channelId);
    if (!channel) return "skip";
    if (!channel.guildId) return "deliver";
    const guild = world.guilds.get(channel.guildId);
    if (!guild || guild.removed || !world.canView(channel)) return "skip";
    // A lazy guild (more than LAZY_GUILD_MEMBERS members) streams only to a session that subscribed to it. Discord's
    // `large` flag alone (> 250 members) does not: "Server Menengah" is large and streams to everyone.
    if (guild.memberCount > LAZY_GUILD_MEMBERS && !session.subscriptions.has(guild.id)) return scope.passive ? "passive" : "skip";
    return "deliver";
  }

  /**
   * Dispatch an event to every session it applies to (live sessions now, disconnected ones into their replay buffer).
   * @param {string} t event name
   * @param {object|((session: object) => object)} d payload (or a per-session builder)
   * @param {{kind: string, channelId?: string, passive?: boolean}} [scope]
   * @returns {{delivered: number, passive: number}}
   */
  function dispatch(t, d, scope = { kind: "raw" }) {
    const result = { delivered: 0, passive: 0 };
    const targets = new Set([...sessions.values()]);
    for (const conn of connections) if (conn.session) targets.add(conn.session);
    for (const session of targets) {
      if (session.expired) continue;
      const decision = decide(session, scope);
      if (decision === "skip") continue;
      if (decision === "passive") {
        const channel = world.channels.get(scope.channelId);
        const updated = [channel];
        // A thread's message also names its parent (a forum's last_message_id is its newest post).
        if (channel.kind === "thread" && world.channels.get(channel.parentId)) {
          updated.push(world.channels.get(channel.parentId));
        }
        pushDispatch(session, "PASSIVE_UPDATE_V2", {
          guild_id: channel.guildId,
          updated_channels: updated.map((c) => ({
            id: c.id,
            last_message_id: world.lastMessageId(c),
            last_pin_timestamp: null,
          })),
          removed_voice_states: [],
          updated_voice_states: [],
          updated_members: [],
        });
        result.passive += 1;
      } else {
        pushDispatch(session, t, typeof d === "function" ? d(session) : d);
        result.delivered += 1;
      }
    }
    stats.dispatches += 1;
    return result;
  }

  /** Close every gateway socket (sessions stay resumable). 1006 = drop the TCP connection without a close frame. */
  function kick(code = 4000) {
    let count = 0;
    for (const conn of [...connections]) {
      detach(conn);
      count += 1;
      if (code === 1006) {
        recordClose(conn, 1006, "abrupt", "server");
        conn.ws.terminate();
      } else {
        recordClose(conn, code, "kicked by test", "server");
        conn.close(code, "kicked by test");
      }
    }
    return count;
  }

  /** Send op 7 RECONNECT on every socket. */
  function reconnect() {
    let count = 0;
    for (const conn of connections) {
      sendOp(conn, 7, null);
      count += 1;
    }
    return count;
  }

  /** Forget every session: the next RESUME gets op 9 (live sockets keep their session until they close). */
  function invalidateSessions() {
    const count = sessions.size;
    for (const session of sessions.values()) {
      session.invalid = true;
      clearTimeout(session.expireTimer);
    }
    sessions.clear();
    return count;
  }

  /**
   * A new token was issued (only the latest one is valid): sockets and sessions of older tokens end with 4004,
   * exactly like REST, which already answers 401 for them.
   * @param {string} current the new token
   * @returns {number} sockets closed
   */
  function revokeOtherTokens(current) {
    let count = 0;
    for (const conn of [...connections]) {
      if (conn.session && conn.session.token !== current) {
        count += 1;
        closeWith(conn, 4004);
      }
    }
    for (const session of [...sessions.values()]) if (session.token !== current) dropSession(session);
    return count;
  }

  /** The token is revoked: close every socket with 4004 and drop every session. */
  function expireAll() {
    let count = 0;
    for (const conn of [...connections]) {
      count += 1;
      closeWith(conn, 4004);
    }
    invalidateSessions();
    return count;
  }

  /** Gateway part of the control `state`. */
  function state() {
    const all = new Set([...sessions.values()]);
    for (const conn of connections) if (conn.session) all.add(conn.session);
    return {
      connections: connections.size,
      sessions: [...all].map((s) => ({
        id: s.id,
        live: Boolean(s.connection),
        seq: s.seq,
        buffered: s.buffer.length,
        invalid: s.invalid,
        subscriptions: [...s.subscriptions],
        createdAt: s.createdAt,
        closedAt: s.closedAt,
      })),
      sessionsSubscribed: [...all]
        .filter((s) => s.subscriptions.size)
        .map((s) => ({ id: s.id, guildIds: [...s.subscriptions] })),
      closes: closes.slice(-50),
    };
  }

  /** Terminate everything (server shutdown). */
  function closeAll() {
    for (const conn of [...connections]) {
      detach(conn);
      conn.ws.terminate();
      conn.dispose();
    }
    connections.clear();
    for (const session of sessions.values()) clearTimeout(session.expireTimer);
    sessions.clear();
    wss.close();
  }

  /** Reset counters and sessions (control reset). */
  function resetState() {
    closes.length = 0;
  }

  return {
    handleUpgrade,
    dispatch,
    kick,
    reconnect,
    invalidateSessions,
    revokeOtherTokens,
    expireAll,
    state,
    closeAll,
    resetState,
  };
}
