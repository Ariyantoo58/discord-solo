// Deterministic stand-in for the office AI gateway (claude-servers): POST /api/v1/chat/completions with x-api-key,
// answers {success, data: completion}. Verdicts come from keywords in the post body so tests can predict them.
// Failure injection: a body containing AI_FAIL_ONCE fails (502) the first time it is seen, AI_FAIL_ALWAYS always.
// Gateway-wide modes (stub.setMode, or POST /_stub/mode {mode} for a stub in another container): ok | fail503 (every
// chat call answers 503) | hang (chat calls never answer) | auth401 (every chat call is refused as a bad key) |
// health_down (also /health fails). GET /_stub/state = { mode, calls, health }.
import http from "node:http";

export const STUB_KEY = "stub-key-not-secret";

function verdictFor(userMessage) {
  const body = String(userMessage.split("\nbody:\n")[1] ?? "").toLowerCase();
  const base = { rev_share: false, non_dev: false, low_confidence: false, rate: "Unknown", engine: "Unknown", nsfw: false };
  if (/\[lfw\]|for hire|looking for work|available for hire/.test(body)) {
    return { ...base, verdict: "rejected", tier: null, reason: "R1: supply side (the poster offers services).", work_summary: "The poster is offering their services." };
  }
  if (/hiring|looking for|need a/.test(body)) {
    const engine = /unity/.test(body) ? "Unity" : /unreal/.test(body) ? "Unreal" : /godot/.test(body) ? "Godot" : /roblox/.test(body) ? "Roblox" : "Unknown";
    const rate = body.match(/\$\s?\d[\d,.]*(?:\s?\/\s?h(?:ou)?r)?/)?.[0] || "Unknown";
    if (/rev ?share/.test(body)) {
      return { ...base, verdict: "approved", tier: 3, reason: "[REV-SHARE] Compensation is revenue share only.", rev_share: true, rate: "rev share", engine, work_summary: "A revenue-share project needs a developer." };
    }
    if (/artist|composer|illustrator/.test(body) && !/programmer|developer|dev\b/.test(body)) {
      return { ...base, verdict: "approved", tier: 3, reason: "[NON-DEV] The deliverable is artwork.", non_dev: true, rate, engine, work_summary: "The buyer needs an artist." };
    }
    return { ...base, verdict: "approved", tier: rate !== "Unknown" ? 1 : 2, reason: "The buyer is looking for a paid developer (R11).", rate, engine, work_summary: `The buyer needs a ${engine} developer.` };
  }
  return { ...base, verdict: "rejected", tier: null, reason: "R3: no work request.", low_confidence: body.length < 20, work_summary: "No lead." };
}

/**
 * 0.3.0: a custom AI filter (response_format json_schema "custom_filter"): match = the post body contains one of the
 * instruction's words of 5+ letters (the instruction is quoted in the system message between """ marks). Deterministic,
 * so tests can predict it: "price or quote" matches a body with "price" or "quote".
 */
export function customVerdictFor(systemMessage, userMessage) {
  const instruction = String(systemMessage.match(/"""([\s\S]*?)"""/)?.[1] ?? "").toLowerCase();
  const words = [...new Set(instruction.match(/[\p{L}\p{N}]{5,}/gu) || [])];
  const body = String(userMessage.split("\nbody:\n")[1] ?? "").toLowerCase();
  const hit = words.find((w) => body.includes(w));
  return hit ? { match: true, reason: `Mentions "${hit}".` } : { match: false, reason: "No filter match." };
}

export function startAiStub({ port = 0, host = "127.0.0.1", key = STUB_KEY } = {}) {
  const seen = new Set();
  const calls = [];
  const modes = new Set(["ok", "fail503", "hang", "auth401", "health_down"]);
  let mode = "ok";
  let healthCalls = 0;
  const hanging = new Set();
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 5_000_000) req.destroy();
    });
    req.on("end", () => {
      const send = (status, obj) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/_stub/state" && req.method === "GET") return send(200, { mode, calls: calls.length, health: healthCalls });
      if (req.url === "/_stub/mode" && req.method === "POST") {
        let next = null;
        try {
          next = JSON.parse(raw || "{}").mode;
        } catch {
          next = null;
        }
        if (!modes.has(next)) return send(400, { error: "bad mode" });
        mode = next;
        if (mode !== "hang") for (const r of hanging) r.destroy();
        return send(200, { mode });
      }
      // Like the real gateway: an unauthenticated health check.
      if (req.method === "GET" && req.url === "/health") {
        healthCalls += 1;
        if (mode === "health_down") return send(503, { success: false, error: { message: "down (stub)" } });
        return send(200, { success: true, data: { status: "ok" } });
      }
      if (req.method !== "POST" || req.url !== "/api/v1/chat/completions") return send(404, { success: false, error: { message: "not found" } });
      if (req.headers["x-api-key"] !== key) return send(401, { success: false, error: { message: "bad key" } });
      if (mode === "auth401") {
        calls.push({ at: Date.now(), payload: null, mode });
        return send(401, { success: false, error: { message: "Invalid API key (stub)" } });
      }
      if (mode === "fail503" || mode === "health_down") {
        calls.push({ at: Date.now(), payload: null, mode });
        return send(503, { success: false, error: { message: "Service unavailable (stub)" } });
      }
      if (mode === "hang") {
        calls.push({ at: Date.now(), payload: null, mode });
        hanging.add(res);
        res.on("close", () => hanging.delete(res));
        return undefined;
      }
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        return send(400, { success: false, error: { message: "bad json" } });
      }
      const user = payload.messages?.find((m) => m.role === "user")?.content || "";
      calls.push({ at: Date.now(), payload });
      // Keyed by the post body (the message also carries judged_at, which changes every second).
      const bodyKey = String(user.split("\nbody:\n")[1] ?? user);
      if (user.includes("AI_FAIL_ALWAYS") || (user.includes("AI_FAIL_ONCE") && !seen.has(bodyKey))) {
        seen.add(bodyKey);
        return send(502, { success: false, error: { message: "upstream failure (stub)" } });
      }
      const system = payload.messages?.find((m) => m.role === "system")?.content || "";
      const content =
        payload.response_format?.json_schema?.name === "custom_filter" ? JSON.stringify(customVerdictFor(system, user)) : JSON.stringify(verdictFor(user));
      return send(200, {
        success: true,
        data: {
          id: `stub-${calls.length}`,
          object: "chat.completion",
          model: "stub-model-1",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        },
      });
    });
  });
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        url: `http://${host}:${address.port}`,
        port: address.port,
        key,
        calls,
        get healthCalls() {
          return healthCalls;
        },
        get mode() {
          return mode;
        },
        setMode(next) {
          if (!modes.has(next)) throw new Error(`bad mode ${next}`);
          mode = next;
          if (mode !== "hang") for (const r of hanging) r.destroy();
        },
        close: () =>
          new Promise((r) => {
            for (const h of hanging) h.destroy();
            server.closeAllConnections?.();
            server.close(r);
          }),
      });
    });
  });
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[process.argv.indexOf("--port") + 1]) || 18621;
  const stub = await startAiStub({ port });
  console.log(`AI stub on ${stub.url}`);
}
