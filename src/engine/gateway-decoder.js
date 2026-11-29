// Gateway frame decoding. The zlib-stream path is the upstream one (discord-servers @ 6fb48947,
// src/services/discord/discord-browser.js:106-109 hasZlibSyncSuffix and :4094-4240: ONE inflator per websocket,
// chunks collected and concatenated once at the Z_SYNC_FLUSH marker, errors reset the inflator). zstd-stream and
// uncompressed text frames are additions (Discord may move the web client to zstd; Node >= 22.15 has zstd).
import zlib from "node:zlib";

/** Zero-allocation suffix check: does this frame end with the zlib sync-flush marker 00 00 ff ff? (upstream verbatim) */
export const hasZlibSyncSuffix = (buf) => {
  const len = buf.length;
  return len >= 4 && buf[len - 4] === 0x00 && buf[len - 3] === 0x00 && buf[len - 2] === 0xff && buf[len - 1] === 0xff;
};

const toBuffer = (payload) =>
  Buffer.isBuffer(payload) ? payload : typeof payload === "string" ? Buffer.from(payload, "utf8") : null;

/**
 * A decoder for ONE gateway websocket. `write(frame)` takes a Playwright websocket frame ({payload, opcode?});
 * every complete JSON payload is handed to onMessage(parsed). onError(error) on a corrupt stream (the caller then
 * reloads the page, as upstream does).
 */
export function createGatewayDecoder(compression, { onMessage, onError }) {
  let closed = false;

  if (compression === "zlib-stream" || compression === "zstd-stream") {
    const isZstd = compression === "zstd-stream";
    if (isZstd && typeof zlib.createZstdDecompress !== "function") {
      throw new Error("zstd_unsupported_by_this_node");
    }
    let stream = isZstd ? zlib.createZstdDecompress() : zlib.createInflate({ chunkSize: 128 * 1024, flush: zlib.constants.Z_SYNC_FLUSH });
    let chunks = [];
    let length = 0;
    const onData = (chunk) => {
      chunks.push(chunk);
      length += chunk.length;
    };
    const onStreamError = (error) => {
      chunks = [];
      length = 0;
      if (!closed) onError?.(error);
    };
    stream.on("data", onData);
    stream.on("error", onStreamError);

    const emit = () => {
      if (length === 0) return;
      const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length);
      chunks = [];
      length = 0;
      let parsed;
      try {
        parsed = JSON.parse(buffer.toString("utf8"));
      } catch (error) {
        onError?.(error);
        return;
      }
      onMessage(parsed);
    };

    return {
      write(frame) {
        if (closed) return;
        const opcode = frame?.opcode ?? frame?.opCode ?? null;
        if (opcode === 8) return; // close frame
        const payload = toBuffer(frame?.payload);
        if (!payload || payload.length === 0) return;
        // Compressed gateways send binary frames only; a text frame here is not ours to inflate.
        if (!(opcode === 2 || Buffer.isBuffer(frame.payload))) return;
        try {
          stream.write(payload);
        } catch (error) {
          onStreamError(error);
          return;
        }
        if (isZstd) {
          // zstd-stream: every websocket message is one flushed zstd block; drain what it produced.
          stream.flush(() => emit());
        } else if (hasZlibSyncSuffix(payload)) {
          stream.flush(zlib.constants.Z_SYNC_FLUSH, () => emit());
        }
      },
      close() {
        if (closed) return;
        closed = true;
        try {
          stream.removeAllListeners("error");
          stream.on("error", () => {});
          stream.removeListener("data", onData);
          stream.end();
        } catch {
          // ignore cleanup errors (upstream endInflator)
        }
        stream = null;
      },
    };
  }

  // No transport compression: each text frame is one JSON payload.
  return {
    write(frame) {
      if (closed) return;
      const text = typeof frame?.payload === "string" ? frame.payload : toBuffer(frame?.payload)?.toString("utf8");
      if (!text) return;
      try {
        onMessage(JSON.parse(text));
      } catch (error) {
        onError?.(error);
      }
    },
    close() {
      closed = true;
    },
  };
}

/** The token from an outbound IDENTIFY (op 2) or RESUME (op 6) frame, else null. (upstream extractGatewayAuthToken) */
export function extractGatewayAuthToken(frame) {
  try {
    const payload = Buffer.isBuffer(frame?.payload)
      ? frame.payload.toString("utf8")
      : typeof frame?.payload === "string"
        ? frame.payload
        : null;
    if (!payload) return null;
    const parsed = JSON.parse(payload);
    if ((parsed?.op !== 2 && parsed?.op !== 6) || !parsed?.d?.token) return null;
    return { token: normalizeDiscordToken(parsed.d.token), op: parsed.op };
  } catch {
    return null;
  }
}

/** Upstream normalizeDiscordToken (discord-browser.js:270-280). */
export function normalizeDiscordToken(token) {
  if (!token || typeof token !== "string") return null;
  const trimmed = token.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === "string" && parsed.trim() ? parsed.trim() : trimmed;
  } catch {
    return trimmed.replace(/^"|"$/g, "");
  }
}

/** Outbound op 37 (guild subscriptions bulk) -> the guild ids it subscribes, else []. (upstream framesent observer) */
export function outboundSubscriptionGuilds(frame) {
  try {
    const raw = Buffer.isBuffer(frame?.payload)
      ? frame.payload.toString("utf8")
      : typeof frame?.payload === "string"
        ? frame.payload
        : null;
    const outbound = raw ? JSON.parse(raw) : null;
    if (outbound?.op !== 37) return [];
    return Object.keys(outbound?.d?.subscriptions || {});
  } catch {
    return [];
  }
}
