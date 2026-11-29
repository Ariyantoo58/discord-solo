// A gateway tap for tests (test only) that reads the fake's gateway EXACTLY the way the engine does
// (upstream discord-browser.js listenForGatewayEvents): page.on("websocket") -> ws.on("framesent") reads the outbound
// JSON text frames (IDENTIFY / RESUME token, op 37) -> ws.on("framereceived") writes every binary payload into ONE
// zlib inflator per socket and, when the payload ends with 00 00 ff ff, flushes with Z_SYNC_FLUSH and JSON.parses
// everything inflated since the previous message.

import zlib from "node:zlib";

const hasZlibSyncSuffix = (buf) => {
  const len = buf.length;
  return len >= 4 && buf[len - 4] === 0x00 && buf[len - 3] === 0x00 && buf[len - 2] === 0xff && buf[len - 1] === 0xff;
};

/**
 * Attach the tap to a Patchright / Playwright page. Attach BEFORE the page opens the gateway.
 * @param {import("patchright").Page} page
 * @param {{isGatewayUrl?: (url: string) => boolean}} [options]
 * @returns {{sockets: object[], received: object[], sent: object[], errors: {parse: number, noData: number,
 *   inflate: number}, waitForReceived: Function, waitForSent: Function, waitUntil: Function}}
 */
export function tapGateway(page, { isGatewayUrl = (url) => /^wss?:\/\/[^/]+\/gateway\/?(\?|$)/.test(url) } = {}) {
  const listeners = new Set();
  const tap = {
    sockets: [],
    received: [],
    sent: [],
    errors: { parse: 0, noData: 0, inflate: 0 },
  };
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  page.on("websocket", (ws) => {
    const url = ws.url();
    if (!isGatewayUrl(url)) return;
    const socket = { index: tap.sockets.length, url, openedAt: Date.now(), closedAt: null, frames: 0 };
    tap.sockets.push(socket);
    const inflator = zlib.createInflate({ chunkSize: 128 * 1024, flush: zlib.constants.Z_SYNC_FLUSH });
    let chunks = [];
    let chunksLength = 0;
    inflator.on("data", (chunk) => {
      chunks.push(chunk);
      chunksLength += chunk.length;
    });
    inflator.on("error", () => {
      tap.errors.inflate += 1;
      chunks = [];
      chunksLength = 0;
    });

    ws.on("framesent", (frame) => {
      const raw = Buffer.isBuffer(frame?.payload)
        ? frame.payload.toString("utf8")
        : typeof frame?.payload === "string"
          ? frame.payload
          : null;
      if (!raw) return;
      try {
        tap.sent.push({ socket: socket.index, at: Date.now(), msg: JSON.parse(raw) });
        notify();
      } catch {
        // not JSON
      }
    });

    ws.on("framereceived", (frame) => {
      const opcode = frame?.opcode ?? frame?.opCode ?? null;
      if (opcode === 8) return;
      const payload = Buffer.isBuffer(frame.payload)
        ? frame.payload
        : typeof frame.payload === "string"
          ? Buffer.from(frame.payload)
          : null;
      if (!payload || payload.length === 0) return;
      const isBinaryFrame = opcode === 2 || Buffer.isBuffer(frame.payload);
      if (!isBinaryFrame) return;
      socket.frames += 1;
      try {
        inflator.write(payload);
      } catch {
        tap.errors.inflate += 1;
        return;
      }
      if (hasZlibSyncSuffix(payload)) {
        inflator.flush(zlib.constants.Z_SYNC_FLUSH, () => {
          if (chunksLength === 0) {
            tap.errors.noData += 1;
            return;
          }
          const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, chunksLength);
          chunks = [];
          chunksLength = 0;
          try {
            tap.received.push({ socket: socket.index, at: Date.now(), msg: JSON.parse(buffer.toString("utf8")) });
            notify();
          } catch {
            tap.errors.parse += 1;
          }
        });
      }
    });

    ws.on("close", () => {
      socket.closedAt = Date.now();
      inflator.removeAllListeners("error");
      inflator.on("error", () => {});
      inflator.end();
      notify();
    });
  });

  /**
   * Resolve with the first truthy value of `check()`, re-evaluated on every frame; reject after timeoutMs.
   * @param {() => any} check
   * @param {{timeoutMs?: number, label?: string}} [options]
   */
  tap.waitUntil = (check, { timeoutMs = 10000, label = "condition" } = {}) =>
    new Promise((resolve, reject) => {
      const first = check();
      if (first) return resolve(first);
      const listener = () => {
        const value = check();
        if (!value) return;
        cleanup();
        resolve(value);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timeout after ${timeoutMs} ms waiting for ${label}`));
      }, timeoutMs);
      const poll = setInterval(listener, 100);
      const cleanup = () => {
        clearTimeout(timer);
        clearInterval(poll);
        listeners.delete(listener);
      };
      listeners.add(listener);
    });

  /** Wait for a received (inflated) gateway message matching `predicate(msg, entry)`. */
  tap.waitForReceived = (predicate, options = {}) =>
    tap.waitUntil(() => tap.received.find((e) => predicate(e.msg, e)), { label: "received frame", ...options });

  /** Wait for a sent gateway message matching `predicate(msg, entry)`. */
  tap.waitForSent = (predicate, options = {}) =>
    tap.waitUntil(() => tap.sent.find((e) => predicate(e.msg, e)), { label: "sent frame", ...options });

  return tap;
}
