// The whole app in-process (createApp: ingest, monitor, catch-up, catcher, routes, real Postgres) with the realtime tab
// replaced by the test: dispatches are handed over like the gateway tap does (session "dispatch" events), and the
// reader reads the fake Discord REST from Node (same URL, headers and answer shape as the in-page fetch). Only uses
// what every version of the app has (createApp, session.reader, session.tap, ingest._chain), so a test built on it
// runs on an older commit too and fails there on the behaviour, not on an import.
import WebSocket from "ws";
import { createApp } from "../../src/app.js";
import { limiter, setOwner } from "../../src/auth/auth-service.js";
import { createGatewayDecoder } from "../../src/engine/gateway-decoder.js";
import { saveAccountIdentity } from "../../src/store/discord-store.js";

export const OWNER = { username: "owner", password: "harness-passphrase-1" };

/** What the reader's page.evaluate(fetch) returns, done from Node. */
export const nodePage = {
  isClosed: () => false,
  async evaluate(_fn, { url, headers }) {
    const res = await fetch(url, { headers });
    const text = await res.text();
    const pick = {};
    for (const name of ["retry-after", "x-ratelimit-remaining", "x-ratelimit-reset-after", "x-ratelimit-scope", "x-ratelimit-global", "content-type"]) {
      const v = res.headers.get(name);
      if (v !== null) pick[name] = v;
    }
    return { status: res.status, text, headers: pick };
  },
};

export async function loginFake(fake) {
  const summary = fake.world.summary();
  const res = await fetch(`${fake.origin}/api/v9/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ login: summary.credentials.email, password: summary.credentials.password, undelete: false }),
  });
  return (await res.json()).token;
}

/** A fresh gateway session: READY + READY_SUPPLEMENTAL (IDENTIFY with these guild versions, like a cached client). */
export function captureReady(origin, token, { guildVersions = {} } = {}) {
  const wsUrl = `${origin.replace("http", "ws")}/gateway/?encoding=json&v=9&compress=zlib-stream`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let ready = null;
    const timer = setTimeout(() => reject(new Error("no READY")), 15_000);
    const decoder = createGatewayDecoder("zlib-stream", {
      onMessage: (m) => {
        if (m.op === 10) {
          ws.send(JSON.stringify({ op: 2, d: { token, capabilities: 30717, properties: {}, compress: false, client_state: { guild_versions: guildVersions } } }));
        }
        if (m.op === 0 && m.t === "READY") ready = m.d;
        if (m.op === 0 && m.t === "READY_SUPPLEMENTAL" && ready) {
          clearTimeout(timer);
          ws.close();
          resolve({ ready, supplemental: m.d });
        }
      },
      onError: reject,
    });
    ws.on("message", (data, isBinary) => isBinary && decoder.write({ opcode: 2, payload: data }));
    ws.on("error", reject);
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitUntil(fn, { timeoutMs = 20_000, everyMs = 50, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * Start the app against the fake. `appOptions` go to createApp (an older version ignores the ones it does not know).
 * Returns { app, tap, dispatch(t, d), connect({ guildVersions }), http(path, opts), base }.
 */
export async function startHarness({ fake, token, appOptions = {}, port = 18690 }) {
  const app = await createApp({ autoStart: false, ...appOptions });
  // the realtime tab, as far as the app looks at it (connected, its token and client headers, op 37 subscriptions)
  const tap = {
    phase: "connected",
    healthy: true,
    token,
    clientHeaders: { "x-super-properties": "e30=", authorization: token },
    subscribedGuilds: new Set(),
    page: nodePage,
    stats: {},
    on() {},
    removeAllListeners() {},
    async stop() {},
  };
  app.session.tap = tap;
  app.session.reader.pacing = { ...app.session.reader.pacing, minIntervalMs: 0, jitterMs: 0, pauseEvery: 0 };
  app.session.reader.origin = fake.origin;
  const address = await app.listen(port, "127.0.0.1");
  const base = `http://127.0.0.1:${address.port}`;
  await setOwner(OWNER.username, OWNER.password);
  limiter.reset();
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-solo": "1" },
    body: JSON.stringify(OWNER),
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];

  /** Hand one dispatch to the app exactly like the tap does, and wait until the ingest applied it. */
  const dispatch = async (t, d) => {
    app.session.emit("dispatch", { t, d, s: null, receivedAt: Date.now() });
    await app.ingest._chain;
  };
  /** A fresh session from the fake (READY + READY_SUPPLEMENTAL), applied; the account identity saved the first time. */
  const connect = async ({ guildVersions = {} } = {}) => {
    const { ready, supplemental } = await captureReady(fake.origin, token, { guildVersions });
    await saveAccountIdentity({ id: ready.user.id, username: ready.user.username, globalName: ready.user.global_name });
    tap.subscribedGuilds.clear(); // a fresh session holds no subscriptions (the real tap does the same on READY)
    await dispatch("READY", ready);
    await dispatch("READY_SUPPLEMENTAL", supplemental);
    return { ready, supplemental };
  };
  const http = async (path, { method = "GET", body } = {}) => {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: { cookie, "x-solo": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json };
  };
  return { app, tap, dispatch, connect, http, base };
}

/** A gateway MESSAGE_CREATE / MESSAGE_UPDATE body of a fake world message record. */
export const asGateway = (fake, record) => fake.world.serializeMessage(record, { gateway: true });
