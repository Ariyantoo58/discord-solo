// The test "outside world" for the Docker E2E (test only), run in its own container next to the app container:
//   :18719  the fake Discord itself (its /_fake/control API is reached from the host through a mapped port)
//   :18720  an outage proxy in front of it = the app's DISCORD_ORIGIN (http://fakes:18720)
//   :18721  the AI stub (the app's AI_BASE_URL: never the real office gateway)
//   :18722  control for the proxy + the AI stub: POST /proxy/down {mode} | /proxy/up | GET /proxy/state |
//           POST /ai/mode {mode} | GET /ai/state
// Env: FAKE_CAPTCHA=on|off (default off), FAKE_LOGIN_LANDING=/quest-home (default none), FAKE_HEARTBEAT_MS.
import http from "node:http";
import { startAiStub } from "../ai-stub/server.mjs";
import { startFakeDiscord } from "../fake-discord/index.mjs";
import { startOutageProxy } from "../fake-discord/outage-proxy.mjs";

const PUBLIC = process.env.FAKE_PUBLIC_ORIGIN || "http://fakes:18720";
const fake = await startFakeDiscord({
  host: "0.0.0.0",
  port: 18719,
  seed: Number(process.env.FAKE_SEED || 1),
  options: {
    captcha: process.env.FAKE_CAPTCHA === "on",
    publicOrigin: PUBLIC,
    loginLanding: process.env.FAKE_LOGIN_LANDING || undefined,
    heartbeatIntervalMs: Number(process.env.FAKE_HEARTBEAT_MS || 41250),
  },
});
const proxy = await startOutageProxy({ listenHost: "0.0.0.0", listenPort: 18720, targetHost: "127.0.0.1", targetPort: 18719 });
const ai = await startAiStub({ host: "0.0.0.0", port: 18721 });

const send = (res, status, body) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
};
const control = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", async () => {
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = {};
    }
    try {
      if (req.method === "POST" && req.url === "/proxy/down") {
        await proxy.down(body.mode || "refuse");
        return send(res, 200, proxy.state());
      }
      if (req.method === "POST" && req.url === "/proxy/up") {
        await proxy.up();
        return send(res, 200, proxy.state());
      }
      if (req.method === "GET" && req.url === "/proxy/state") return send(res, 200, proxy.state());
      if (req.method === "POST" && req.url === "/ai/mode") {
        ai.setMode(body.mode);
        return send(res, 200, { mode: ai.mode });
      }
      if (req.method === "GET" && req.url === "/ai/state") return send(res, 200, { mode: ai.mode, calls: ai.calls.length, health: ai.healthCalls });
      return send(res, 404, { error: "unknown" });
    } catch (error) {
      return send(res, 400, { error: String(error?.message || error) });
    }
  });
});
await new Promise((r) => control.listen(18722, "0.0.0.0", r));
const summary = fake.world.summary();
console.log(`[fakes] fake Discord :18719 (public ${PUBLIC}) behind the outage proxy :18720, AI stub :18721, control :18722; ${summary.totals.guilds} guilds, ${summary.totals.messages} messages`);

const stop = async () => {
  await proxy.close().catch(() => {});
  await fake.close().catch(() => {});
  await ai.close().catch(() => {});
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
