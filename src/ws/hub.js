import { WebSocketServer } from "ws";
import { peekSession, resolveSession, sessionStillValid } from "../auth/auth-service.js";
import config from "../config.js";
import { accessHelpText, hostAllowed, originAllowed, parseCookies } from "../http/middleware.js";
import log from "../log.js";

/**
 * The one websocket (/ws). Only the owner's authenticated browser tabs connect (cookie + Origin checked at upgrade).
 * Server -> client: JSON text events {type, data}; binary messages are login-screencast JPEG frames, sent only to
 * sockets that asked for them ("login.watch"). Client -> server: small JSON messages (login input, activity ping).
 * An open socket does NOT keep the session alive: only "activity" (real user input in the page) touches it, and every
 * socket is re-checked each minute and closed with 4401 when its session is gone.
 */

const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_MESSAGES_PER_10S = 400;
const RECHECK_MS = 60_000;

export function createHub() {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  const clients = new Set();
  const handlers = new Map(); // type -> async (data, client) => void
  let recheckTimer = null;

  function send(client, type, data) {
    if (client.ws.readyState !== client.ws.OPEN) return;
    try {
      client.ws.send(JSON.stringify({ type, data }));
    } catch (error) {
      log.warn("[ws] send failed", { error });
    }
  }

  function broadcast(type, data) {
    const text = JSON.stringify({ type, data });
    for (const client of clients) {
      if (client.ws.readyState === client.ws.OPEN) client.ws.send(text);
    }
  }

  function broadcastBinary(buffer, filter = (c) => c.watchLogin) {
    for (const client of clients) {
      if (!filter(client) || client.ws.readyState !== client.ws.OPEN) continue;
      // Drop frames for a slow client instead of queueing megabytes.
      if (client.ws.bufferedAmount > 2 * 1024 * 1024) continue;
      client.ws.send(buffer, { binary: true });
    }
  }

  function on(type, handler) {
    handlers.set(type, handler);
  }

  async function handleUpgrade(req, socket, head) {
    // A client reset during the session check must not crash the app (Node removes its own handler before "upgrade").
    const onSocketError = () => socket.destroy();
    socket.on("error", onSocketError);
    try {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname !== "/ws") return socket.destroy();
      if (!originAllowed(req.headers.origin) || !req.headers.origin || !hostAllowed(req.headers.host)) {
        const body = `origin_not_allowed: ${accessHelpText()}\n`;
        socket.write(
          `HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
        );
        return socket.destroy();
      }
      const token = parseCookies(req.headers.cookie)[config.auth.cookieName];
      // peek, not resolve: a reconnecting socket (proxy idle drops) must not keep a forgotten tab's session alive.
      const session = token ? await peekSession(token) : null;
      if (!session) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        return socket.destroy();
      }
      if (socket.destroyed) return undefined;
      socket.off("error", onSocketError);
      wss.handleUpgrade(req, socket, head, (ws) => attach(ws, token, session));
    } catch (error) {
      log.warn("[ws] upgrade failed", { error });
      socket.destroy();
    }
    return undefined;
  }

  function attach(ws, token, session) {
    const client = { ws, token, idHash: session.idHash, watchLogin: false, window: [], chain: Promise.resolve(), validUntil: 0 };
    clients.add(client);
    // Messages of one socket are handled strictly in arrival order: a "mouse down" must reach Chrome before its
    // "mouse up" (handled concurrently, the per-message session check could reorder them and drop the click).
    ws.on("message", (raw, isBinary) => {
      client.chain = client.chain.then(() => onMessage(raw, isBinary)).catch(() => {});
    });
    const onMessage = async (raw, isBinary) => {
      if (isBinary) return;
      const now = Date.now();
      client.window = client.window.filter((t) => now - t < 10_000);
      client.window.push(now);
      if (client.window.length > MAX_MESSAGES_PER_10S) {
        ws.close(4429, "rate_limited");
        return;
      }
      let msg;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== "string") return;
      if (msg.type === "activity") {
        const still = await resolveSession(client.token).catch(() => null);
        if (!still) ws.close(4401, "session_expired");
        return;
      }
      if (msg.type === "login.watch") {
        client.watchLogin = true;
      } else if (msg.type === "login.unwatch") {
        client.watchLogin = false;
      }
      const handler = handlers.get(msg.type);
      if (!handler) return;
      try {
        // Re-validate before any action that reaches the Discord browser (cached for 2 s: a typing burst is not
        // 100 DB round trips).
        if (Date.now() > client.validUntil) {
          if (!(await sessionStillValid(client.idHash))) {
            ws.close(4401, "session_expired");
            return;
          }
          client.validUntil = Date.now() + 2000;
        }
        const reply = await handler(msg.data ?? {}, client);
        if (reply !== undefined && msg.id) send(client, "reply", { id: msg.id, ok: true, result: reply });
      } catch (error) {
        if (msg.id) send(client, "reply", { id: msg.id, ok: false, error: error?.code || error?.message || "error" });
      }
    };
    ws.on("close", () => clients.delete(client));
    ws.on("error", () => clients.delete(client));
    for (const [type, data] of hub.snapshotProviders) {
      Promise.resolve()
        .then(() => data())
        .then((value) => value !== undefined && send(client, type, value))
        .catch(() => {});
    }
  }

  function start() {
    recheckTimer = setInterval(async () => {
      for (const client of clients) {
        const ok = await sessionStillValid(client.idHash).catch(() => true);
        if (!ok) client.ws.close(4401, "session_expired");
      }
    }, RECHECK_MS);
    recheckTimer.unref();
  }

  function closeAll() {
    if (recheckTimer) clearInterval(recheckTimer);
    for (const client of clients) client.ws.close(1001, "server_shutdown");
    clients.clear();
  }

  /** Close every socket of a logged-out / password-changed session set. */
  function closeSessions(predicate = () => true) {
    for (const client of clients) if (predicate(client)) client.ws.close(4401, "session_closed");
  }

  const hub = {
    handleUpgrade,
    broadcast,
    broadcastBinary,
    on,
    start,
    closeAll,
    closeSessions,
    snapshotProviders: new Map(), // type -> () => data, sent to every new socket
    get size() {
      return clients.size;
    },
  };
  return hub;
}
