// B5 (FIXLIST-2026-11-24): opened any other way than its own address (another port of an SSH tunnel, the LAN IP, a
// hostname), the app answers with a human-readable explanation (which address, the same-port SSH tunnel), never a
// bare 403, and nothing new is exposed. Real HTTP app + Postgres (discord_solo_test). Every case fails on 2b3d52f.
import nodeHttp from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createApp } from "../../src/app.js";
import { limiter, setOwner } from "../../src/auth/auth-service.js";
import { recreateTestDb } from "./test-db.js";

let app;
const PORT = 18690; // PUBLIC_ORIGIN in vitest.config.js = http://127.0.0.1:18690
const PW = "access-passphrase-1";

/** A request with an explicit Host (what a browser sends for the address it opened). */
function raw(path, { method = "GET", host = `127.0.0.1:${PORT}`, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = nodeHttp.request(
      {
        host: "127.0.0.1",
        port: PORT,
        path,
        method,
        headers: { host, ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}), ...headers },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => {
          text += c;
        });
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, type: res.headers["content-type"] || "", text, json });
        });
      }
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

beforeAll(async () => {
  await recreateTestDb();
  app = await createApp({ autoStart: false });
  await app.listen(PORT, "127.0.0.1");
  await setOwner("owner", PW);
});

afterAll(async () => {
  await app.close();
});

describe("B5: access only through the app's own address, explained in words", () => {
  it("REGRESSION: the page opened via another port / the LAN IP is a readable help page, not the app", async () => {
    for (const host of [`localhost:9000`, `192.168.16.20:${PORT}`, `solo.example.com`, `127.0.0.1:${PORT + 1}`]) {
      const r = await raw("/", { host });
      expect(r.status, host).toBe(403);
      expect(r.type).toMatch(/text\/html/);
      expect(r.text).toContain('<html lang="en">');
      expect(r.text).toContain("Open Discord Solo at its configured address");
      expect(r.text).toContain(`http://127.0.0.1:${PORT}`);
      expect(r.text).toContain(`ssh -N -L ${PORT}:127.0.0.1:${PORT}`);
      expect(r.text).toContain(`http://localhost:${PORT}`);
      expect(r.text).not.toMatch(/<script/i);
    }
  });

  it("REGRESSION: the API at a wrong address says origin_not_allowed with the way in; the right address works", async () => {
    const wrong = await raw("/api/auth/state", { host: "localhost:9000" });
    expect(wrong.status).toBe(403);
    expect(wrong.json).toMatchObject({ error: "origin_not_allowed", open: `http://127.0.0.1:${PORT}`, tunnelOpen: `http://localhost:${PORT}` });
    expect(wrong.json.message).toMatch(/SSH tunnel/);
    const right = await raw("/api/auth/state");
    expect(right.status).toBe(200);
    expect(right.json.access.allowedOrigins).toEqual([`http://127.0.0.1:${PORT}`]);
  });

  it("REGRESSION: a login POST with a foreign Origin is refused with the explanation (not a bare csrf_rejected)", async () => {
    limiter.reset();
    const r = await raw("/api/auth/login", {
      method: "POST",
      headers: { "x-solo": "1", origin: "http://localhost:9000" },
      body: { username: "owner", password: PW },
    });
    expect(r.status).toBe(403);
    expect(r.json).toMatchObject({ error: "origin_not_allowed" });
    expect(r.json.message).toContain(`http://127.0.0.1:${PORT}`);
    // The real owner at the real address still gets in; a missing X-Solo header is still plain CSRF.
    const ok = await raw("/api/auth/login", { method: "POST", headers: { "x-solo": "1", origin: `http://127.0.0.1:${PORT}` }, body: { username: "owner", password: PW } });
    expect(ok.status).toBe(200);
    const noHeader = await raw("/api/auth/login", { method: "POST", headers: { origin: `http://127.0.0.1:${PORT}` }, body: { username: "owner", password: PW } });
    expect(noHeader.json).toMatchObject({ error: "csrf_rejected" });
  });

  it("the websocket at a wrong address is refused with a text reason", async () => {
    const res = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { host: "localhost:9000", origin: "http://localhost:9000" } });
      ws.on("unexpected-response", (_req, r) => {
        let text = "";
        r.on("data", (c) => {
          text += c;
        });
        r.on("end", () => resolve({ status: r.statusCode, text }));
      });
      ws.on("error", () => {});
    });
    expect(res.status).toBe(403);
    expect(res.text).toContain("origin_not_allowed");
    expect(res.text).toContain(`ssh -N -L ${PORT}:127.0.0.1:${PORT}`);
  });
});
