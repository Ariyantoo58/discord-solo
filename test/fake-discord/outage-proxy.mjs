// A TCP forwarder in front of the fake Discord (test only) that can simulate an outage while the fake keeps its
// state (token, gateway sessions): the app's Chrome talks to the proxy, the test talks to the fake directly.
//   down("refuse")    the proxy stops listening and resets every open connection: connection refused, like Discord /
//                     the route being gone (what the 2026-11-24 audit probe did by closing the fake).
//   down("blackhole") a dead line: open connections go silent (nothing flows either way, nothing is closed) and new
//                     ones are not answered (the listener is gone), so requests in flight hang until the client
//                     times out and a fresh TCP connect fails, from the browser and from Node alike.
//   down("hang")      Discord answers TCP but never HTTP: connections are accepted and held, nothing flows (a TCP
//                     connect succeeds: "the page is slow", not "the line is down").
//   up()              normal forwarding again; connections held through an outage are destroyed.
import net from "node:net";

export async function startOutageProxy({ listenHost = "127.0.0.1", listenPort = 0, targetHost = "127.0.0.1", targetPort }) {
  if (!targetPort) throw new Error("targetPort is required");
  let mode = "up";
  let server = null;
  let port = listenPort;
  const pairs = new Set(); // { client, upstream }
  const held = new Set(); // sockets accepted during a blackhole
  const stats = { accepted: 0, forwarded: 0, refusedPeriods: 0, blackholed: 0, downSince: null, transitions: [] };

  const destroyPair = (pair, reset = false) => {
    pairs.delete(pair);
    for (const s of [pair.client, pair.upstream]) {
      if (!s || s.destroyed) continue;
      if (reset && typeof s.resetAndDestroy === "function") s.resetAndDestroy();
      else s.destroy();
    }
  };

  const onConnection = (client) => {
    stats.accepted += 1;
    client.on("error", () => {});
    if (mode === "blackhole" || mode === "hang") {
      stats.blackholed += 1;
      held.add(client);
      client.on("close", () => held.delete(client));
      client.on("data", () => {}); // swallow, never answer
      return;
    }
    stats.forwarded += 1;
    const upstream = net.connect({ host: targetHost, port: targetPort });
    const pair = { client, upstream };
    pairs.add(pair);
    upstream.on("error", () => destroyPair(pair));
    client.on("close", () => destroyPair(pair));
    upstream.on("close", () => destroyPair(pair));
    client.pipe(upstream);
    upstream.pipe(client);
  };

  const listen = () =>
    new Promise((resolve, reject) => {
      server = net.createServer(onConnection);
      server.once("error", reject);
      server.listen(port, listenHost, () => {
        server.off("error", reject);
        port = server.address().port;
        resolve();
      });
    });

  await listen();

  const note = (what) => {
    stats.transitions.push({ at: Date.now(), what });
    if (stats.transitions.length > 200) stats.transitions.shift();
  };

  return {
    get port() {
      return port;
    },
    get origin() {
      return `http://${listenHost === "0.0.0.0" ? "127.0.0.1" : listenHost}:${port}`;
    },
    get mode() {
      return mode;
    },
    stats,
    /** Simulate the outage. */
    async down(kind = "refuse") {
      if (!["refuse", "blackhole", "hang"].includes(kind)) throw new Error("kind must be refuse, blackhole or hang");
      if (mode !== "up") await this.up();
      stats.downSince = Date.now();
      note(`down:${kind}`);
      if (kind === "refuse") {
        mode = "refuse";
        stats.refusedPeriods += 1;
        const closing = new Promise((resolve) => server.close(() => resolve()));
        for (const pair of [...pairs]) destroyPair(pair, true);
        await closing;
        server = null;
        return;
      }
      mode = kind;
      if (kind === "blackhole") {
        // New connections get no answer at all (no listener); the open ones below just go silent.
        const closing = new Promise((resolve) => server.close(() => resolve()));
        server = null;
        void closing;
      }
      // Existing connections go silent: nothing is forwarded any more, nothing is closed.
      for (const pair of pairs) {
        pair.client.unpipe(pair.upstream);
        pair.upstream.unpipe(pair.client);
        pair.client.removeAllListeners("data");
        pair.upstream.removeAllListeners("data");
        pair.client.on("data", () => {});
        pair.upstream.on("data", () => {});
      }
    },
    /** End the outage. */
    async up() {
      if (mode === "up") return;
      note("up");
      const was = mode;
      mode = "up";
      stats.downSince = null;
      if (was === "refuse") {
        await listen();
        return;
      }
      // After a blackhole / hang every connection that lived through it is dead (as after a real outage).
      for (const pair of [...pairs]) destroyPair(pair);
      for (const s of [...held]) s.destroy();
      held.clear();
      if (!server) await listen();
    },
    state() {
      return { mode, port, open: pairs.size, held: held.size, ...stats, transitions: stats.transitions.slice(-20) };
    },
    async close() {
      for (const pair of [...pairs]) destroyPair(pair);
      for (const s of [...held]) s.destroy();
      if (server) await new Promise((resolve) => server.close(() => resolve()));
      server = null;
    },
  };
}
