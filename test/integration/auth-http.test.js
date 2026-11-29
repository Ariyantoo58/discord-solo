// Real Postgres (discord_solo_test) + the real HTTP app (no Discord): single-user auth, sessions, CSRF, headers,
// path traversal on media / export downloads, websocket auth.
import nodeHttp from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createApp } from "../../src/app.js";
import { changePassword, limiter, login, peekSession, resolveSession, setOwner } from "../../src/auth/auth-service.js";
import { q } from "../../src/db/pool.js";
import { recreateTestDb } from "./test-db.js";

let app;
let base;
const PW = "integration-passphrase-1";

async function http(path, { method = "GET", body, cookie, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: "manual",
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, headers: res.headers, text };
}

/** A request with the path sent byte-for-byte (fetch would normalise "../"). */
function rawGet(path, cookie) {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const req = nodeHttp.request({ host: url.hostname, port: url.port, path, method: "GET", headers: cookie ? { cookie } : {} }, (res) => {
      let body = "";
      res.on("data", (c) => {
        body += c;
      });
      res.on("end", () => resolve({ status: res.statusCode, body, type: res.headers["content-type"] || "" }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function loginCookie() {
  const r = await http("/api/auth/login", { method: "POST", body: { username: "owner", password: PW }, headers: { "x-solo": "1" } });
  expect(r.status).toBe(200);
  return r.headers.get("set-cookie").split(";")[0];
}

beforeAll(async () => {
  await recreateTestDb();
  app = await createApp({ autoStart: false });
  const address = await app.listen(18690, "127.0.0.1");
  base = `http://127.0.0.1:${address.port}`;
  await setOwner("owner", PW);
});

afterAll(async () => {
  await app.close();
});

describe("single-user auth service", () => {
  it("logs in, resolves, and expires on idle and on the absolute limit", async () => {
    limiter.reset();
    const { token } = await login({ username: "owner", password: PW, ip: "10.0.0.1" });
    const s = await resolveSession(token);
    expect(s).toBeTruthy();
    await q("UPDATE auth_session SET last_seen_at = now() - interval '29 minutes' WHERE id_hash = $1", [s.idHash]);
    expect(await peekSession(token)).toBeTruthy();
    const { rows: before } = await q("SELECT last_seen_at FROM auth_session WHERE id_hash = $1", [s.idHash]);
    expect(Date.now() - new Date(before[0].last_seen_at).getTime()).toBeGreaterThan(28 * 60_000); // peek did not touch
    await q("UPDATE auth_session SET last_seen_at = now() - interval '31 minutes' WHERE id_hash = $1", [s.idHash]);
    expect(await resolveSession(token)).toBeNull();
    expect((await q("SELECT 1 FROM auth_session WHERE id_hash = $1", [s.idHash])).rows).toHaveLength(0);
    const second = await login({ username: "owner", password: PW, ip: "10.0.0.1" });
    await q("UPDATE auth_session SET expires_at = now() - interval '1 second'");
    expect(await resolveSession(second.token)).toBeNull();
  });

  it("never stores the token; a wrong username costs a full check and is rate limited", async () => {
    limiter.reset();
    const { token } = await login({ username: "owner", password: PW, ip: "10.0.0.2" });
    const { rows } = await q("SELECT id_hash FROM auth_session");
    expect(rows.every((r) => r.id_hash !== token && /^[0-9a-f]{64}$/.test(r.id_hash))).toBe(true);
    for (let i = 0; i < 5; i += 1) {
      await expect(login({ username: `nobody${i}`, password: "x", ip: "10.0.0.3" })).rejects.toMatchObject({ code: "invalid_credentials" });
    }
    await expect(login({ username: "owner", password: PW, ip: "10.0.0.3" })).rejects.toMatchObject({ code: "too_many_attempts" });
    limiter.reset();
  });

  it("changing the password needs the current one and closes every other session", async () => {
    limiter.reset();
    const a = await login({ username: "owner", password: PW, ip: "10.0.0.4" });
    const b = await login({ username: "owner", password: PW, ip: "10.0.0.5" });
    const sa = await resolveSession(a.token);
    await expect(changePassword({ currentPassword: "wrong", newPassword: "another-passphrase-2", sessionIdHash: sa.idHash, ip: "10.0.0.4" })).rejects.toMatchObject({ code: "wrong_current_password" });
    await expect(changePassword({ currentPassword: PW, newPassword: "short", sessionIdHash: sa.idHash, ip: "10.0.0.4" })).rejects.toMatchObject({ code: "weak_password" });
    await changePassword({ currentPassword: PW, newPassword: "another-passphrase-2", sessionIdHash: sa.idHash, ip: "10.0.0.4" });
    expect(await resolveSession(a.token)).toBeTruthy();
    expect(await resolveSession(b.token)).toBeNull();
    await expect(login({ username: "owner", password: PW, ip: "10.0.0.6" })).rejects.toMatchObject({ code: "invalid_credentials" });
    await setOwner("owner", PW); // restore for the HTTP tests (also closes every session)
    limiter.reset();
  });
});

describe("HTTP surface", () => {
  it("cookie flags, security headers, CSRF and Origin checks", async () => {
    limiter.reset();
    const noCsrf = await http("/api/auth/login", { method: "POST", body: { username: "owner", password: PW } });
    expect(noCsrf.status).toBe(403);
    const ok = await http("/api/auth/login", { method: "POST", body: { username: "owner", password: PW }, headers: { "x-solo": "1" } });
    const setCookie = ok.headers.get("set-cookie");
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(ok.headers.get("content-security-policy")).toMatch(/frame-ancestors 'none'/);
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    const cookie = setCookie.split(";")[0];
    expect((await http("/api/status", { cookie })).status).toBe(200);
    expect((await http("/api/status")).status).toBe(401);
    const evil = await http("/api/discord/realtime/stop", { method: "POST", cookie, headers: { "x-solo": "1", origin: "http://evil.example" } });
    expect(evil.status).toBe(403);
    const noHeader = await http("/api/discord/realtime/stop", { method: "POST", cookie });
    expect(noHeader.status).toBe(403);
    const out = await http("/api/auth/logout", { method: "POST", cookie, headers: { "x-solo": "1" } });
    expect(out.status).toBe(200);
    expect((await http("/api/status", { cookie })).status).toBe(401);
  });

  it("media and export downloads refuse traversal and unknown ids", async () => {
    limiter.reset();
    const cookie = await loginCookie();
    for (const p of [
      "/media/../../etc/passwd",
      "/media/ab/..%2F..%2Fetc%2Fpasswd",
      `/media/zz/${"ab".repeat(32)}.png`,
      `/media/ab/${"ab".repeat(32)}.png/../../x`,
      "/media/ab/notahash.png",
    ]) {
      const r = await rawGet(p, cookie);
      expect(r.body, p).not.toMatch(/root:|\/bin\/bash/);
      expect([400, 404], `${p} -> ${r.status}`).toContain(r.status);
    }
    expect((await http(`/media/ab/${"ab".repeat(32)}.png`)).status).toBe(401);
    expect((await http("/api/export/..%2F..%2Fetc/download", { cookie })).status).toBe(400);
    expect((await http("/api/export/00000000-0000-0000-0000-000000000000/download", { cookie })).status).toBe(404);
  });

  it("the websocket needs the session cookie and our Origin", async () => {
    limiter.reset();
    const cookie = await loginCookie();
    const wsUrl = base.replace("http", "ws");
    const attempt = (headers) =>
      new Promise((resolve) => {
        const ws = new WebSocket(`${wsUrl}/ws`, { headers });
        ws.on("open", () => {
          ws.close();
          resolve("open");
        });
        ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
        ws.on("error", () => resolve("error"));
      });
    expect(await attempt({ origin: base })).toBe(401);
    expect(await attempt({ origin: "http://evil.example", cookie })).toBe(403);
    expect(await attempt({ cookie })).toBe(403); // no Origin at all
  });

  // 0.3.0 (R3): DMs / group DMs can be watched too (leads / custom AI filters on a DM); categories, unknown ids and
  // garbage still cannot. (Until 0.2.0 a DM was refused here.)
  it("watch list accepts only real guild channels and DMs", async () => {
    limiter.reset();
    const cookie = await loginCookie();
    await q("INSERT INTO guild (id, name) VALUES (1, 'G') ON CONFLICT DO NOTHING");
    await q(
      "INSERT INTO channel (id, guild_id, kind, type, name) VALUES (11, 1, 'guild', 0, 'jobs'), (12, NULL, 'dm', 1, NULL), (13, 1, 'guild', 4, 'Kategori') ON CONFLICT DO NOTHING"
    );
    const r = await http("/api/watch", {
      method: "PUT",
      cookie,
      headers: { "x-solo": "1" },
      body: { items: [{ channelId: "11" }, { channelId: "12" }, { channelId: "13" }, { channelId: "99" }, { channelId: "abc" }] },
    });
    expect(r.status).toBe(200);
    expect(r.json.map((w) => w.channelId).sort()).toEqual(["11", "12"]);
  });
});
