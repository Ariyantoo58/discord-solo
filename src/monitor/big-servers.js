// R1 (0.3.0): big servers stream their messages only to a session that opened them (a lazy guild: more than
// LARGE_GUILD_MEMBER_THRESHOLD members, or any server Discord announces with a passive update = "this session is not
// subscribed"). With "Monitor large servers too" on (the default) Solo opens EVERY such server the account is in; off =
// only the ones with a watched channel (0.2.0). Like upstream (discord-large-server-recovery-service.js) the opening is
// a person's click in the realtime tab's server bar, after which Discord's own client subscribes (its op 37 frame).
//
// Pacing: the first open 8-20 s after a fresh session (READY), then one server at a time, 8-25 s apart (jittered),
// watched servers first, then the ones Discord says have new messages, then by size; at most maxOpensPerHour opens in
// any rolling hour (persisted, so a crash loop cannot exceed it); per server and session at most attemptsPerSession,
// 2 min x4^(n-1) apart. A RESUME keeps the subscriptions (nothing is reopened); a READY starts over.
//
// Read marking (the finding, see DEPLOY-0.3.0.md): a click opens the server's channel in the official client, which
// acknowledges ("reads") a channel it shows, account-wide, so it shows as read on the owner's phone (INFERRED from the
// client's behaviour; the fake cannot show it; verify with a real account). 0.2.0 (and upstream) then LEFT the tab on
// that channel for the whole session, so every later message there was marked read too, and every tab reload reopened
// it. 0.3.0 goes back to the Direct Messages home (the Discord logo; no channel open) as soon as Discord's client has
// sent its subscription, after a short human pause: the exposure shrinks from "for ever" to the 2-5 s glance.
import config from "../config.js";
import { q } from "../db/pool.js";
import log from "../log.js";
import { getSetting, setSetting } from "../store/settings.js";

const blog = log.child("[big-servers]");
export const BIG_SERVERS_SETTING = "monitor_big_servers"; // { enabled: boolean }
export const BIG_CLICKS_SETTING = "big_server_clicks"; // { at: [epoch ms] } the rolling-hour budget

const HOUR = 3600_000;

export class BigServers {
  constructor({ session, hub = null, timings = config.bigServers, threshold = config.discord.largeGuildMemberThreshold, random = Math.random } = {}) {
    this.session = session;
    this.hub = hub;
    this.t = { ...config.bigServers, ...timings };
    this.threshold = threshold;
    this.random = random;
    this.enabled = true;
    this.gen = 0; // session generation: +1 on every READY (a fresh session holds no subscriptions)
    this.perServer = new Map(); // guildId -> { gen, attempts, lastAt, lastResult, unsubscribedAt }
    this.passiveSeen = new Map(); // guildId -> last passive update (this session)
    this.clicks = [];
    this._pass = null;
    this._again = null;
    this._stopped = false;
    this._timer = null;
    this.lastPass = null;
  }

  async load() {
    const s = await getSetting(BIG_SERVERS_SETTING).catch(() => null);
    this.enabled = s?.enabled !== false;
    const c = await getSetting(BIG_CLICKS_SETTING).catch(() => null);
    this.clicks = (Array.isArray(c?.at) ? c.at : []).filter((t) => Number.isFinite(t) && Date.now() - t < HOUR);
    return this.enabled;
  }

  async setEnabled(enabled) {
    this.enabled = enabled !== false;
    await setSetting(BIG_SERVERS_SETTING, { enabled: this.enabled, at: new Date().toISOString() });
    if (this.enabled) this.kick("setting_on");
    return this.status();
  }

  stop() {
    this._stopped = true;
    clearTimeout(this._timer);
  }

  _rand(min, max) {
    return Math.round(min + this.random() * Math.max(0, max - min));
  }

  _sleep(ms) {
    return new Promise((r) => {
      const t = setTimeout(r, ms);
      t.unref?.();
    });
  }

  clicksLastHour(now = Date.now()) {
    this.clicks = this.clicks.filter((t) => now - t < HOUR);
    return this.clicks.length;
  }

  _budgetFreeAt(now = Date.now()) {
    if (this.clicksLastHour(now) < this.t.maxOpensPerHour) return now;
    return this.clicks[0] + HOUR + 1000;
  }

  _state(guildId) {
    let st = this.perServer.get(guildId);
    if (!st || st.gen !== this.gen) {
      st = { gen: this.gen, attempts: 0, lastAt: 0, lastResult: null, unsubscribedAt: 0 };
      this.perServer.set(guildId, st);
    }
    return st;
  }

  /** Subscribed in this session: Discord's client sent its op 37 for it, and no passive update said otherwise since. */
  isSubscribed(guildId) {
    const tap = this.session?.tap;
    if (!tap?.subscribedGuilds?.has(guildId)) return false;
    const st = this.perServer.get(guildId);
    return !(st && st.gen === this.gen && st.unsubscribedAt > st.lastAt);
  }

  /** The servers to open now, best first. */
  async targets() {
    const flagged = [...this.passiveSeen.keys()];
    const { rows } = await q(
      `SELECT g.id::text, g.name, g.member_count,
              EXISTS (SELECT 1 FROM watch w WHERE w.guild_id = g.id) AS watched
         FROM guild g
        WHERE g.present AND (g.member_count > $1 OR g.id = ANY($2::bigint[]))`,
      [this.threshold, flagged]
    );
    const list = rows
      .filter((g) => this.enabled || g.watched)
      .map((g) => ({ ...g, active: this.passiveSeen.has(g.id) }))
      .sort((a, b) => Number(b.watched) - Number(a.watched) || Number(b.active) - Number(a.active) || (b.member_count ?? 0) - (a.member_count ?? 0));
    return list;
  }

  _due(guildId, now = Date.now()) {
    if (this.isSubscribed(guildId)) return false;
    const st = this._state(guildId);
    if (st.attempts >= this.t.attemptsPerSession) return false;
    if (st.attempts > 0 && now - st.lastAt < this.t.retryBackoffMs * 4 ** (st.attempts - 1)) return false;
    return true;
  }

  /** A fresh session (READY): nothing is subscribed; open the servers again (after a first human pause). */
  onReady() {
    this.gen += 1;
    this.passiveSeen.clear();
    this.kick("ready", { firstDelay: true });
  }

  /**
   * Discord says this session is not subscribed to that server while it has new messages: reopen it (bounded), unless
   * a click a moment ago may still be on its way (passiveGraceMs).
   */
  onPassive({ guildId }) {
    if (!guildId) return;
    this.passiveSeen.set(guildId, Date.now());
    const st = this._state(guildId);
    if (Date.now() - st.lastAt < this.t.passiveGraceMs) return;
    if (this.session?.tap?.subscribedGuilds?.has(guildId)) st.unsubscribedAt = Date.now();
    this.kick("passive");
  }

  /** Run a pass now (one at a time; a kick during a pass runs another one after it). */
  kick(reason = "kick", { firstDelay = false } = {}) {
    if (this._stopped) return null;
    if (this._pass) {
      this._again = { reason, firstDelay: Boolean(this._again?.firstDelay || firstDelay) };
      return this._pass;
    }
    const gen = this.gen;
    this._pass = this._runPass(gen, reason, firstDelay)
      .catch((error) => blog.warn("big-server pass failed", { error: error?.message }))
      .finally(() => {
        this._pass = null;
        const again = this._again;
        this._again = null;
        if (again && !this._stopped) this.kick(again.reason, { firstDelay: again.firstDelay });
      });
    return this._pass;
  }

  async _runPass(gen, reason, firstDelay) {
    if (this.session?.reader?.blocked) return; // B6: while Discord refuses the account, nothing is opened either
    if (firstDelay) await this._sleep(this._rand(this.t.firstDelayMinMs, this.t.firstDelayMaxMs));
    const pass = { reason, startedAt: new Date().toISOString(), opened: 0, results: [] };
    this.lastPass = pass;
    for (;;) {
      if (this._stopped || gen !== this.gen) return;
      if (!this.session?.tap?.healthy) return; // the next READY / passive update starts a new pass
      // B6 (review 2026-11-27): Discord flagged the account during the pass: not one more click
      if (this.session?.reader?.blocked) return;
      const now = Date.now();
      const next = (await this.targets()).find((g) => this._due(g.id, now));
      if (!next) break;
      const freeAt = this._budgetFreeAt(now);
      if (freeAt > now) {
        blog.info("hourly open budget reached; the rest waits", { maxOpensPerHour: this.t.maxOpensPerHour, resumeInMs: freeAt - now });
        clearTimeout(this._timer);
        this._timer = setTimeout(() => this.kick("budget_free"), freeAt - now);
        this._timer.unref?.();
        pass.budgetReached = true;
        break;
      }
      const result = await this._open(next.id, gen);
      pass.opened += 1;
      pass.results.push({ guildId: next.id, ...result });
      this.hub?.broadcast("bigservers", await this.status().catch(() => null));
      await this._sleep(this._rand(this.t.pauseMinMs, this.t.pauseMaxMs));
    }
    pass.finishedAt = new Date().toISOString();
  }

  async _open(guildId, gen) {
    const st = this._state(guildId);
    st.attempts += 1;
    st.lastAt = Date.now();
    this.clicks.push(st.lastAt);
    setSetting(BIG_CLICKS_SETTING, { at: this.clicks.slice(-this.t.maxOpensPerHour * 2) }).catch(() => {});
    const click = await this.session.clickGuild(guildId);
    if (!click?.clicked) {
      st.lastResult = click?.reason || "click_failed";
      blog.warn("big server not opened", { guildId, why: st.lastResult });
      return { clicked: false, why: st.lastResult };
    }
    const deadline = Date.now() + this.t.subscribeWaitMs;
    while (Date.now() < deadline && gen === this.gen && !this.session?.tap?.subscribedGuilds?.has(guildId)) await this._sleep(150);
    const subscribed = Boolean(this.session?.tap?.subscribedGuilds?.has(guildId));
    st.lastResult = subscribed ? "subscribed" : "no_subscription";
    // a person glances at the server, then goes back to the Direct Messages home (nothing open to mark as read)
    await this._sleep(this._rand(this.t.dwellMinMs, this.t.dwellMaxMs));
    const home = await this.session.returnHome().catch((error) => ({ clicked: false, reason: error?.message }));
    blog.info("big server opened", { guildId, subscribed, home: home?.clicked ? "back" : home?.reason || "?" });
    return { clicked: true, subscribed, home: Boolean(home?.clicked) };
  }

  async status() {
    const targets = await this.targets().catch(() => []);
    const all = await q("SELECT count(*)::int AS n FROM guild WHERE present AND member_count > $1", [this.threshold])
      .then((r) => r.rows[0].n)
      .catch(() => 0);
    return {
      enabled: this.enabled,
      bigServers: all,
      targets: targets.length,
      subscribed: targets.filter((g) => this.isSubscribed(g.id)).length,
      waiting: targets.filter((g) => !this.isSubscribed(g.id)).map((g) => ({ id: g.id, name: g.name, attempts: this._state(g.id).attempts, last: this._state(g.id).lastResult })),
      opensLastHour: this.clicksLastHour(),
      maxOpensPerHour: this.t.maxOpensPerHour,
      threshold: this.threshold,
      lastPass: this.lastPass,
    };
  }
}
