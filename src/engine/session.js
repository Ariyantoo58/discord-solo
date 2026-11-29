// NEW: the single-account orchestrator (upstream spread this over the realtime executor, the login broker and the
// slave service). Owns the ONE browser, the gateway tap, the reader and the login flow; derives one connection state
// for the UI; refuses a session that belongs to another Discord user than the one this install holds.
// B3 (2026-11-24): while the owner wants monitoring (desired = running), a listener that gave up (the tap's breaker
// parked it: phase failed) or a start that failed is retried with a backoff (30 s doubling to 15 min, reset after a
// stable connection), instead of staying "Gagal" for good. Network outages are handled inside the tap ("offline").
import { EventEmitter } from "node:events";
import config from "../config.js";
import log from "../log.js";
import { DiscordBrowser } from "./browser.js";
import { GatewayTap } from "./gateway-tap.js";
import { LoginFlow } from "./login-flow.js";
import { DiscordReader } from "./reader.js";

const slog = log.child("[session]");
export const RETRY_BASE_MS = 30_000;
export const RETRY_MAX_MS = 15 * 60_000;
const STABLE_CONNECTION_MS = 10 * 60_000;

export class DiscordSession extends EventEmitter {
  /**
   * @param {object} deps
   * @param {() => Promise<{discordUserId: string|null}>} deps.getAccount
   * @param {(user: object) => Promise<void>} deps.saveIdentity  first login / login ulang of the same user
   */
  constructor({ getAccount, saveIdentity, browserOptions = {}, tapTimings = {}, pacing, retry = {}, loginWatch = {} } = {}) {
    super();
    this.getAccount = getAccount;
    this.saveIdentity = saveIdentity;
    this.browser = new DiscordBrowser(browserOptions);
    this.tapTimings = tapTimings;
    this.loginWatch = loginWatch;
    this.retryTimings = { baseMs: retry.baseMs ?? RETRY_BASE_MS, maxMs: retry.maxMs ?? RETRY_MAX_MS };
    this.tap = null;
    this.login = null;
    this.wrongAccount = null; // { expected, actual }
    this.expectedUserId = null;
    this.lastError = null;
    this.retry = null; // { at, attempt, reason } while a restart is scheduled
    this._startFailures = 0;
    this._connectedAt = null;
    this._shuttingDown = false;
    this.desired = "stopped"; // what the owner asked for: running | stopped
    this.reader = new DiscordReader({
      // Waits (up to 60 s) for a healthy realtime tab: a read during a gateway reconnect resumes after it.
      getPage: async () => {
        for (let i = 0; i < 120; i += 1) {
          const tap = this.tap;
          if (!tap || ["login_required", "failed", "stopped"].includes(tap.phase)) return null;
          if (tap.healthy && tap.page && !tap.page.isClosed()) return tap.page;
          await new Promise((r) => setTimeout(r, 500));
        }
        return null;
      },
      getToken: () => this.tap?.token || null,
      getClientHeaders: () => this.tap?.clientHeaders || null,
      ...(pacing ? { pacing } : {}),
    });
    this.reader.onUnauthorized = () => {
      if (this.tap && this.tap.phase !== "login_required") this.tap._loginRequired("reader_unauthorized");
    };
    this.browser.on("closed", () => {
      if (this._shuttingDown) return;
      if (this.tap && this.desired === "running") {
        slog.warn("browser closed underneath the realtime tap; restarting in 5 s");
        const tap = this.tap;
        this.tap = null;
        tap.removeAllListeners();
        tap.stop().catch(() => {});
        this._emitState();
        setTimeout(() => {
          if (!this._shuttingDown && this.desired === "running" && !this.tap && !this.login) {
            this.startRealtime({ reason: "browser_closed" }).catch(() => {});
          }
        }, 5000).unref();
      }
    });
  }

  /** The owner's choice changed (persisted by the app so a restart honours it). Never on a shutdown. */
  _setDesired(desired, reason) {
    const changed = this.desired !== desired;
    this.desired = desired;
    if (changed && !this._shuttingDown) this.emit("desired", { desired, reason });
  }

  /** One state for the UI. */
  get state() {
    if (this.login) return "logging_in";
    if (this.wrongAccount) return "wrong_account";
    if (!this.tap) return this.lastError ? "error" : "stopped";
    switch (this.tap.phase) {
      case "starting":
        return "starting";
      case "connected":
        return "connected";
      case "reconnecting":
        return "reconnecting";
      case "offline":
        return "offline";
      case "login_required":
        return "login_required";
      case "failed":
        return "error";
      default:
        return "stopped";
    }
  }

  snapshot() {
    const tap = this.tap;
    return {
      state: this.state,
      desired: this.desired,
      wrongAccount: this.wrongAccount,
      lastError: this.lastError,
      retry: this.retry ? { ...this.retry } : null,
      login: this.login ? { loginId: this.login.id, state: this.login.state, startedAt: this.login.startedAt } : null,
      gateway: tap
        ? {
            phase: tap.phase,
            healthy: tap.healthy,
            heartbeatIntervalMs: tap.heartbeatIntervalMs,
            hasToken: Boolean(tap.token),
            hasClientHeaders: Boolean(tap.clientHeaders),
            subscribedGuilds: [...tap.subscribedGuilds],
            failedReason: tap.failedReason || null,
            ...tap.stats,
          }
        : null,
      reader: { ...this.reader.stats },
      browser: { launched: this.browser.isLaunched, launchedAt: this.browser.launchedAt, realtimePath: this.browser.realtimePath?.() ?? null },
    };
  }

  _emitState() {
    this.emit("state", this.snapshot());
  }

  async startRealtime({ reason = "owner" } = {}) {
    if (this.login) throw Object.assign(new Error("login_in_progress"), { code: "login_in_progress" });
    if (this._shuttingDown) throw Object.assign(new Error("shutting_down"), { code: "shutting_down" });
    // One start at a time (a boot auto-start and an owner click must not build two taps on one tab).
    if (this._starting) return this._starting;
    this._starting = this._startRealtime(reason).finally(() => {
      this._starting = null;
    });
    return this._starting;
  }

  /** The owner's "Coba sekarang": an offline listener checks the network now, a parked / failed one restarts now. */
  async retryNow() {
    if (this.desired !== "running") return this.startRealtime({ reason: "owner" });
    if (this.tap?.phase === "offline") {
      this.tap.probeNow();
      return this.snapshot();
    }
    this._clearRetry();
    return this.startRealtime({ reason: "owner_retry" });
  }

  async _startRealtime(reason) {
    if (reason === "owner") this._startFailures = 0;
    this._setDesired("running", reason);
    if (this.tap && !["failed", "stopped", "login_required"].includes(this.tap.phase)) return this.snapshot();
    this._clearRetry();
    if (this.tap) await this._dropTap();
    this.wrongAccount = null;
    this.lastError = null;
    this.expectedUserId = (await this.getAccount()).discordUserId || null;
    const tap = new GatewayTap({ browser: this.browser, timings: this.tapTimings });
    this.tap = tap;
    tap.on("phase", ({ phase }) => {
      if (phase === "connected") {
        this._connectedAt = Date.now();
        this.lastError = null;
      }
      this._emitState();
    });
    tap.on("login_required", () => this._emitState());
    tap.on("failed", ({ reason: why }) => this._onTapFailed(tap, why));
    tap.on("online_hint", () => this._onOnlineHint(tap));
    tap.on("dispatch", (event) => this._onDispatch(event));
    slog.info("starting realtime", { reason });
    this._emitState();
    try {
      await tap.start();
    } catch (error) {
      if (this.tap !== tap || this._shuttingDown) return this.snapshot(); // stopped / replaced meanwhile
      this.lastError = String(error?.code || error?.message || error).slice(0, 200);
      slog.error("realtime start failed", { error });
      if (this.tap === tap) await this._dropTap();
      this._scheduleStartRetry(`start_failed:${this.lastError}`);
      this._emitState();
      throw Object.assign(new Error("realtime_start_failed"), { code: "realtime_start_failed" });
    }
    return this.snapshot();
  }

  /** The tap's breaker parked the listener (B3): while the owner wants monitoring, start it again later. */
  _onTapFailed(tap, why) {
    if (this.tap !== tap) return;
    this.lastError = String(why || "gateway_recovery_failed").slice(0, 200);
    slog.warn("realtime listener gave up", { reason: this.lastError, desired: this.desired });
    if (this.lastError === "browser_network_stuck" && !this._shuttingDown) {
      // The browser cannot reach Discord while this machine can: a fresh Chrome on the next start (review 2026-11-24).
      slog.warn("the browser's network looks stuck; Chrome is restarted with the next start");
      this.browser.close().catch(() => {});
    }
    if (this.desired === "running" && !this._shuttingDown) this._scheduleStartRetry(this.lastError);
    this._emitState();
  }

  /** The browser says its network is back while the listener is parked: retry soon instead of at the next step. */
  _onOnlineHint(tap) {
    if (this.tap !== tap || tap.phase !== "failed" || this.desired !== "running" || this._shuttingDown) return;
    if (Date.now() - (this._lastOnlineHintAt || 0) < 60_000) return; // at most once a minute
    this._lastOnlineHintAt = Date.now();
    slog.info("browser reports its network is back: restarting the parked listener now");
    this._clearRetry();
    this.startRealtime({ reason: "network_online" }).catch(() => {});
  }

  /**
   * A failed start (Chrome would not launch, the profile is locked...) or a parked listener is retried while the
   * owner wants monitoring: 30 s, 1, 2, 4, 8, then every 15 min. A connection that stayed up 10 min resets the count.
   */
  _scheduleStartRetry(reason = "retry") {
    if (this._connectedAt && Date.now() - this._connectedAt > STABLE_CONNECTION_MS) this._startFailures = 0;
    this._connectedAt = null;
    this._startFailures += 1;
    const { baseMs, maxMs } = this.retryTimings;
    const delay = Math.min(maxMs, baseMs * 2 ** Math.min(this._startFailures - 1, 10));
    clearTimeout(this._startRetryTimer);
    this.retry = { at: Date.now() + delay, attempt: this._startFailures, reason: String(reason).slice(0, 200) };
    slog.info("realtime restart scheduled", { inMs: delay, attempt: this._startFailures, reason: this.retry.reason });
    this._startRetryTimer = setTimeout(() => {
      this._startRetryTimer = null;
      this.retry = null;
      const parked = !this.tap || this.tap.phase === "failed";
      if (this.desired === "running" && parked && !this.login && !this._shuttingDown) {
        this.startRealtime({ reason: "retry_after_failure" }).catch(() => {});
      } else {
        this._emitState();
      }
    }, delay);
    this._startRetryTimer.unref?.();
  }

  _clearRetry() {
    clearTimeout(this._startRetryTimer);
    this._startRetryTimer = null;
    this.retry = null;
  }

  /** Synchronous on purpose: every dispatch is forwarded in the order the gateway delivered it. */
  _onDispatch(event) {
    if (this.wrongAccount) return;
    if (event.t === "READY") {
      const actual = event.d?.user?.id ? String(event.d.user.id) : null;
      const expected = this.expectedUserId;
      if (expected && actual && expected !== actual) {
        this.wrongAccount = { expected, actual };
        slog.error("the browser profile is logged in as another Discord user; realtime stopped", this.wrongAccount);
        this._setDesired("stopped", "wrong_account");
        this._clearRetry();
        this._dropTap().finally(() => this._emitState());
        return;
      }
    }
    this.emit("dispatch", event);
  }

  async _dropTap() {
    const tap = this.tap;
    this.tap = null;
    if (!tap) return;
    tap.removeAllListeners();
    await tap.stop().catch((error) => slog.warn("tap stop failed", { error }));
  }

  async stopRealtime({ reason = "owner", closeBrowser = false } = {}) {
    this._setDesired("stopped", reason);
    this._clearRetry();
    this._startFailures = 0;
    await this._dropTap();
    if (closeBrowser) await this.browser.close();
    slog.info("realtime stopped", { reason });
    this._emitState();
    return this.snapshot();
  }

  /** Start the live login; frames go to onFrame. Resolves once the flow is running (not when it ends). */
  async startLogin({ onFrame }) {
    if (this.login) return { loginId: this.login.id, state: this.login.state };
    if (this._shuttingDown) throw Object.assign(new Error("shutting_down"), { code: "shutting_down" });
    const resume = this.desired === "running";
    this._clearRetry();
    await this._dropTap();
    this.wrongAccount = null;
    const flow = new LoginFlow({ browser: this.browser, onFrame, watch: this.loginWatch });
    this.login = flow;
    flow.on("status", (status) => this.emit("login.status", status));
    this._emitState();
    flow
      .run()
      .then(async (result) => {
        if (this.login === flow) this.login = null;
        if (result.ok) {
          const { discordUserId } = await this.getAccount();
          if (discordUserId && discordUserId !== result.user.id) {
            this.wrongAccount = { expected: discordUserId, actual: result.user.id };
            this.emit("login.status", { loginId: flow.id, state: "failed", reason: "wrong_account", ...this.wrongAccount });
            this._emitState();
            return;
          }
          await this.saveIdentity(result.user);
          this.emit("login.status", { loginId: flow.id, state: "connected", user: result.user });
          await this.startRealtime({ reason: "login_success" }).catch(() => {});
        } else if (resume) {
          // Whatever ended the login (cancel, timeout, error), monitoring that was running comes back (review #9).
          await this.startRealtime({ reason: `login_${result.reason}` }).catch(() => {});
        }
        this._emitState();
      })
      .catch((error) => {
        slog.error("login flow crashed", { error });
        if (this.login === flow) this.login = null;
        this._emitState();
      });
    return { loginId: flow.id, state: flow.state };
  }

  async loginInput(events) {
    if (!this.login) throw Object.assign(new Error("no_login"), { code: "no_login" });
    return this.login.input(events);
  }

  cancelLogin() {
    if (!this.login) return false;
    this.login.cancel();
    return true;
  }

  replayLoginFrame() {
    this.login?.screencast?.replayLastFrame();
  }

  /** Discord's own server ids for big-server subscription clicks. */
  async clickGuild(guildId) {
    if (!this.tap?.healthy) return { clicked: false, reason: "not_connected" };
    return this.browser.clickGuildInRealtimePage(guildId);
  }

  /** Back to the Direct Messages home after a big-server click (0.3.0). */
  async returnHome() {
    if (!this.tap?.healthy) return { clicked: false, reason: "not_connected" };
    return this.browser.returnHomeInRealtimePage();
  }

  /** App shutdown (SIGTERM): close Chrome cleanly so its profile is written and unlocked (B2). Not an owner choice. */
  async shutdown() {
    this._shuttingDown = true;
    this.desired = "stopped";
    this._clearRetry();
    if (this.login) this.login.cancel();
    // A start in flight gets to finish its first step (bounded) so its tab / Chrome are closed below, not orphaned.
    if (this._starting) await Promise.race([this._starting.catch(() => {}), new Promise((r) => setTimeout(r, 5_000).unref?.())]);
    await this._dropTap();
    await this.browser.close();
  }
}

export const defaultSessionOptions = { origin: config.discord.origin };
