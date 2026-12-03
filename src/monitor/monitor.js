// Wires the session to the ingest and keeps the account's health: connection state changes become health_event rows
// + a websocket push. 0.3.0: every READY / passive update records catch-up gaps (catchup.js, inside the ingest chain)
// and starts the big-server pass (big-servers.js); unknown threads are looked up with one paced read; a partial READY
// guild Solo has no structure for is read once (/guilds/<id> + /guilds/<id>/channels).
// (upstream discord-gap-backfill-service.js + discord-large-server-recovery-service.js, rebuilt for one account)
import { q } from "../db/pool.js";
import { ACCOUNT_FLAG_CODES } from "../engine/reader.js";
import log from "../log.js";
import { upsertChannels, upsertGuilds } from "../store/discord-store.js";
import { channelInfo, noteThreadParent, watchedGuildIds } from "./watch.js";

const mlog = log.child("[monitor]");
const RESOLVE_FAIL_MS = 6 * 3600_000; // a channel that answered 403 / 404 is not looked up again for 6 h
const RESOLVE_MAX_QUEUE = 500;
// Lookups of threads in servers without a watched channel are only for names in the feed: at most this many an hour
// (the ones in watched servers decide leads / AI filters / "watched only" and go first, inside the read caps).
const RESOLVE_UNWATCHED_PER_HOUR = 120;
const NO_ACCESS_CODES = new Set([50001, 50013, 10003]);

export class Monitor {
  constructor({ session, ingest, hub, catchup = null, bigServers = null }) {
    this.session = session;
    this.ingest = ingest;
    this.hub = hub;
    this.catchup = catchup;
    this.bigServers = bigServers;
    this.lastState = null;
    this._resolveQueue = new Map(); // channelId -> { guildId, priority, at }
    this._resolveFailed = new Map(); // channelId -> until (ms)
    this._resolveLowAt = []; // timestamps of low-priority lookups (hourly cap)
    this._resolving = null;
    this._repaired = new Set(); // guild ids whose structure was read in this process
    this.resolveStats = { resolved: 0, failed: 0, pending: 0, lastAt: null };
  }

  start() {
    this.session.on("dispatch", (event) => this.ingest.handle(event));
    this.session.on("state", (snapshot) => this._onState(snapshot));
    this.ingest.on("ready", () => {
      this.bigServers?.onReady();
      this.catchup?.kick();
    });
    this.ingest.on("passive", (p) => this.bigServers?.onPassive(p));
    this.ingest.on("channel.unknown", (u) => this.requestResolve(u));
    this.ingest.on("structure.missing", ({ guildIds }) => this.repairStructure(guildIds).catch((error) => mlog.warn("structure repair failed", { error: error?.code || error?.message })));
    this.catchup?.start();
  }

  stop() {
    clearTimeout(this._resolveTimer);
    this.catchup?.stop();
    this.bigServers?.stop();
  }

  /** 0.2.0's backfill numbers, now from the catch-up (the Account page shows them). */
  get backfillStats() {
    const s = this.catchup?.stats || {};
    return { runs: s.gapsDone || 0, read: s.reads || 0, stored: s.stored || 0, lastAt: s.lastAt || null, lastError: s.lastError || null };
  }

  async _onState(snapshot) {
    const state = snapshot.state;
    this.hub.broadcast("status.connection", snapshot);
    if (state === "connected") {
      this.catchup?.kick();
      this._kickResolve();
      // A RESUME keeps the subscriptions but may have cut a pass short: carry on with the servers still closed (a
      // fresh READY starts its own pass with the first human pause; that one is ingest "ready" -> onReady).
      const gw = snapshot.gateway;
      if (gw?.lastResumedAt && (!gw.lastReadyAt || gw.lastResumedAt > gw.lastReadyAt)) this.bigServers?.kick("resumed");
    }
    if (state === this.lastState) return;
    const previous = this.lastState;
    this.lastState = state;
    await q("INSERT INTO health_event (kind, detail) VALUES ('state', $1)", [
      JSON.stringify({ state, previous, wrongAccount: snapshot.wrongAccount || null }),
    ]).catch(() => {});
  }

  /** A message arrived in a channel Solo does not know (a thread it never saw): look it up once. */
  requestResolve({ channelId, guildId }) {
    const id = String(channelId);
    if (this._resolveQueue.has(id)) return;
    const failedUntil = this._resolveFailed.get(id);
    if (failedUntil && Date.now() < failedUntil) return;
    const priority = watchedGuildIds().includes(String(guildId)) ? 1 : 2;
    // review 2026-11-27: with store-all off, a thread in a server with no watched channel can never be stored (its
    // held message is dropped whatever the answer): no read for it
    if (priority > 1 && this.ingest?.storeAll === false) return;
    if (this._resolveQueue.size >= RESOLVE_MAX_QUEUE) {
      // keep the watched servers' lookups: drop the oldest unwatched one
      const drop = [...this._resolveQueue.entries()].find(([, v]) => v.priority > 1);
      if (!drop) return;
      this._resolveQueue.delete(drop[0]);
    }
    this._resolveQueue.set(id, { guildId: guildId ? String(guildId) : null, priority, at: Date.now() });
    this.resolveStats.pending = this._resolveQueue.size;
    this._kickResolve();
  }

  _kickResolve() {
    if (this._resolving || !this._resolveQueue.size) return this._resolving;
    this._resolving = this._resolveLoop()
      .catch((error) => mlog.warn("thread lookup stopped", { error: error?.code || error?.message }))
      .finally(() => {
        this._resolving = null;
      });
    return this._resolving;
  }

  /** One retry timer for the lookups (a capped / out-of-budget loop does not pile up timers). */
  _resolveLater(ms) {
    clearTimeout(this._resolveTimer);
    this._resolveTimer = setTimeout(() => this._kickResolve(), Math.max(1000, ms));
    this._resolveTimer.unref?.();
  }

  /** Lookups for servers with no watched channel: only names + their catch-up; they wait while storage or the share says so. */
  _lowLookupAllowed() {
    if ((this.ingest?.storage?.state || "ok") !== "ok") return false;
    return this.catchup ? this.catchup.lowShareLeft() : true;
  }

  _readsAllowed() {
    const reader = this.session?.reader;
    if (!reader || reader.blocked || this.session.state !== "connected") return false;
    return Boolean(this.session.tap?.clientHeaders?.["x-super-properties"]);
  }

  async _resolveLoop() {
    for (;;) {
      if (!this._resolveQueue.size || !this._readsAllowed()) return;
      const [id, entry] = [...this._resolveQueue.entries()].sort((a, b) => a[1].priority - b[1].priority || a[1].at - b[1].at)[0];
      // known by now (a THREAD_CREATE / thread sync / the catch-up told Solo about it): no read needed
      if (await channelInfo(id)) {
        this._resolveQueue.delete(id);
        this.resolveStats.pending = this._resolveQueue.size;
        await this.ingest.onChannelResolved(id);
        continue;
      }
      if (entry.priority > 1) {
        // the best one left is for a server with no watched channel: they all wait while storage / the share says so
        if (!this._lowLookupAllowed()) {
          this._resolveLater(5 * 60_000);
          return;
        }
        const now = Date.now();
        this._resolveLowAt = this._resolveLowAt.filter((t) => now - t < 3600_000);
        if (this._resolveLowAt.length >= RESOLVE_UNWATCHED_PER_HOUR) {
          this._resolveLater(this._resolveLowAt[0] + 3600_000 - now + 1000);
          return;
        }
        this._resolveLowAt.push(now);
      }
      this._resolveQueue.delete(id);
      this.resolveStats.pending = this._resolveQueue.size;
      let res;
      try {
        res = await this.session.reader.get(`/channels/${id}`, {}, { budget: "monitor" });
      } catch (error) {
        // put it back for later (budget / reconnect), unless Discord refuses the account (the unblock restarts reads)
        if (!ACCOUNT_FLAG_CODES.includes(error?.code)) this._resolveQueue.set(id, entry);
        if (error?.code === "read_budget") {
          const at = Date.parse(error.detail || "") || Date.now() + 600_000;
          this._resolveLater(at - Date.now() + 1000);
        }
        return;
      }
      this.resolveStats.lastAt = new Date().toISOString();
      if (res.status === 200 && res.data?.id) {
        const channel = res.data;
        if (channel.parent_id && [10, 11, 12].includes(channel.type)) noteThreadParent(channel.id, channel.parent_id);
        await upsertChannels([channel], { guildId: channel.guild_id ?? entry.guildId });
        this.resolveStats.resolved += 1;
        await this.ingest.onChannelResolved(id);
      } else {
        this.resolveStats.failed += 1;
        if (this._resolveFailed.size > 5000) {
          const now = Date.now();
          for (const [key, until] of this._resolveFailed) if (until <= now) this._resolveFailed.delete(key);
          if (this._resolveFailed.size > 5000) this._resolveFailed.clear();
        }
        this._resolveFailed.set(id, Date.now() + RESOLVE_FAIL_MS);
        if (!(res.status === 403 || res.status === 404 || NO_ACCESS_CODES.has(res.discordCode))) mlog.warn("thread lookup failed", { status: res.status });
      }
    }
  }

  /**
   * A READY guild in data_mode "partial" assumes the client has the guild cached; Solo has no structure for it (a first
   * connect from a profile whose client kept its cache): read it once, like the client fetches a guild it lacks.
   */
  async repairStructure(guildIds) {
    for (const guildId of guildIds || []) {
      if (this._repaired.has(guildId)) continue;
      this._repaired.add(guildId);
      for (let i = 0; i < 120 && !this._readsAllowed(); i += 1) await new Promise((r) => setTimeout(r, 500));
      if (!this._readsAllowed()) return;
      const guild = await this.session.reader.get(`/guilds/${guildId}`, {}, { budget: "monitor" });
      if (guild.status === 200 && guild.data?.id) await upsertGuilds([guild.data]);
      const channels = await this.session.reader.get(`/guilds/${guildId}/channels`, {}, { budget: "monitor" });
      if (channels.status === 200 && Array.isArray(channels.data)) {
        await upsertChannels(channels.data, { guildId });
        await this.catchup?.recordGaps(
          channels.data.map((c) => String(c.id)),
          { reason: "repair" }
        );
      }
      mlog.info("structure read for a partial READY guild", { guildId, channels: Array.isArray(channels.data) ? channels.data.length : 0 });
    }
  }
}
