import path from "node:path";

/**
 * All runtime settings, read once from the environment. Nothing else in the app reads process.env.
 * Test-only switches (a fake Discord origin, plain-http CDN, private CDN hosts) need SOLO_TEST_MODE=1, so a
 * production config can never point the engine anywhere but the real Discord by accident.
 */

export const APP_NAME = "Discord Solo";
export const APP_VERSION = "0.3.0";

const env = process.env;

const str = (name, fallback = "") => {
  const value = env[name];
  return value === undefined || value === "" ? fallback : String(value);
};

const int = (name, fallback, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`config: ${name} must be a number`);
  return Math.min(max, Math.max(min, Math.round(value)));
};

const bool = (name, fallback) => {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(raw).toLowerCase());
};

const list = (name, fallback) =>
  str(name, fallback)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

function load() {
  const testMode = bool("SOLO_TEST_MODE", false);
  const dataDir = path.resolve(str("DATA_DIR", "./data"));
  const port = int("PORT", 18610, { min: 1, max: 65535 });
  const host = str("HOST", "127.0.0.1");

  const discordOrigin = str("DISCORD_ORIGIN", "https://discord.com").replace(/\/+$/, "");
  if (discordOrigin !== "https://discord.com" && !testMode) {
    throw new Error("config: DISCORD_ORIGIN may only differ from https://discord.com with SOLO_TEST_MODE=1");
  }
  const cdnAllowHttp = bool("DISCORD_CDN_ALLOW_HTTP", false);
  const allowPrivateHosts = bool("DISCORD_ALLOW_PRIVATE_HOSTS", false);
  if ((cdnAllowHttp || allowPrivateHosts) && !testMode) {
    throw new Error("config: DISCORD_CDN_ALLOW_HTTP / DISCORD_ALLOW_PRIVATE_HOSTS need SOLO_TEST_MODE=1");
  }

  const publicOrigins = list("PUBLIC_ORIGIN", `http://127.0.0.1:${port},http://localhost:${port}`).map((o) =>
    o.replace(/\/+$/, "")
  );

  const conversationDelayMaxMs = int("EXPORT_CONVERSATION_DELAY_MAX_MS", testMode ? 0 : 5_000, { min: 0, max: 600_000 });
  return Object.freeze({
    testMode,
    host,
    port,
    publicOrigins,
    // Express "trust proxy" (e.g. "loopback" or "1") when the app sits behind a reverse proxy / tunnel: the login rate
    // limit then sees the real client IP instead of the proxy's. Empty = trust nothing (direct connections).
    trustProxy: str("TRUST_PROXY", ""),
    databaseUrl: str("DATABASE_URL", "postgres://solo:solo@127.0.0.1:18611/discord_solo"),
    dataDir,
    profileDir: path.join(dataDir, "profile"),
    mediaDir: path.join(dataDir, "media"),
    exportDir: path.join(dataDir, "exports"),
    webDir: path.resolve(str("WEB_DIR", "./web/dist")),
    logLevel: str("LOG_LEVEL", "info"),
    secretKey: str("SOLO_SECRET_KEY", ""),
    auth: Object.freeze({
      // __Host- (HTTPS only): bound to this exact host, never sent to other ports / subdomains.
      cookieName: bool("COOKIE_SECURE", false) ? "__Host-solo_sid" : "solo_sid",
      cookieSecure: bool("COOKIE_SECURE", false),
      idleMinutes: int("SESSION_IDLE_MINUTES", 30, { min: 1, max: 24 * 60 }),
      maxHours: int("SESSION_MAX_HOURS", 12, { min: 1, max: 24 * 30 }),
      ipFailures: int("LOGIN_IP_MAX_FAILURES", 5, { min: 1, max: 100 }),
      ipWindowMinutes: int("LOGIN_IP_WINDOW_MINUTES", 15, { min: 1, max: 24 * 60 }),
      globalFailuresPerHour: int("LOGIN_GLOBAL_MAX_FAILURES_PER_HOUR", 30, { min: 1, max: 10000 }),
      minPasswordLength: 12,
    }),
    discord: Object.freeze({
      origin: discordOrigin,
      apiBase: `${discordOrigin}/api/v9`,
      gatewayHosts: list("DISCORD_GATEWAY_HOSTS", "gateway.discord.gg,gateway-*.discord.gg"),
      cdnHosts: list(
        "DISCORD_CDN_HOSTS",
        "cdn.discordapp.com,media.discordapp.net,images-ext-*.discordapp.net,cdn.discord.com,media.discord.com"
      ),
      cdnAllowHttp,
      allowPrivateHosts,
      loginTimeoutMs: int("DISCORD_LOGIN_TIMEOUT_MS", 5 * 60 * 1000, { min: 30_000, max: 30 * 60 * 1000 }),
      largeGuildMemberThreshold: int("LARGE_GUILD_MEMBER_THRESHOLD", 75_000, { min: 0 }),
      autoStartRealtime: bool("AUTO_START_REALTIME", true),
      // 0.3.0: every incoming message on the account is stored (DMs, group DMs, every server channel, threads, forum
      // posts). false = only DMs + watched channels (0.2.0). The storage guard below keeps it from filling the disk.
      storeAllMessages: bool("MONITOR_STORE_ALL", true),
    }),
    // Big servers (more than LARGE_GUILD_MEMBER_THRESHOLD members) stream their messages only to a session that opened
    // them. Solo opens them in its Discord tab like a person (a click in the server bar), one at a time, then goes back
    // to the Direct Messages home. The owner's switch "Pantau server besar juga" (Pengaturan) is the on / off.
    bigServers: Object.freeze({
      // Rolling-hour cap on server opens. A fresh session (READY) needs every big server opened again; a RESUME keeps
      // them (upstream prod 11-10..11-18: 199 of 203 RESUMEs kept the subscription, 0 of 70 READYs did), and upstream
      // saw ~9 fresh sessions a day. 30 / hour re-opens up to 30 big servers once an hour and turns a reconnect loop into
      // at most one open every 2 minutes on average, slower than a person going through their servers.
      maxOpensPerHour: int("BIG_SERVER_MAX_OPENS_PER_HOUR", 30, { min: 1, max: 120 }),
      firstDelayMinMs: int("BIG_SERVER_FIRST_DELAY_MIN_MS", 8_000, { min: 0 }),
      firstDelayMaxMs: int("BIG_SERVER_FIRST_DELAY_MAX_MS", 20_000, { min: 0 }),
      // the pause between two opens (on the DM home), uniform in [min, max]
      pauseMinMs: int("BIG_SERVER_PAUSE_MIN_MS", 8_000, { min: 0 }),
      pauseMaxMs: int("BIG_SERVER_PAUSE_MAX_MS", 25_000, { min: 0 }),
      // how long Solo stays on an opened server once Discord's client subscribed it (a person glancing at it)
      dwellMinMs: int("BIG_SERVER_DWELL_MIN_MS", 1_500, { min: 0 }),
      dwellMaxMs: int("BIG_SERVER_DWELL_MAX_MS", 4_000, { min: 0 }),
      subscribeWaitMs: int("BIG_SERVER_SUBSCRIBE_WAIT_MS", 8_000, { min: 500 }),
      // upstream discord-large-server-recovery-service.js: 3 attempts per server and session, 2 min x4^(n-1) apart,
      // a passive update within 20 s of a click is ignored (it can trail a click that worked)
      attemptsPerSession: int("BIG_SERVER_ATTEMPTS_PER_SESSION", 3, { min: 1, max: 10 }),
      retryBackoffMs: int("BIG_SERVER_RETRY_BACKOFF_MS", 120_000, { min: 1_000 }),
      passiveGraceMs: int("BIG_SERVER_PASSIVE_GRACE_MS", 20_000, { min: 0 }),
    }),
    browser: Object.freeze({
      channel: str("BROWSER_CHANNEL", "chrome"),
      executablePath: str("BROWSER_EXECUTABLE_PATH", ""),
      headless: bool("BROWSER_HEADLESS", false),
      // Chrome's own sandbox (user namespaces). On by default; the Docker image turns it off because Docker's default
      // seccomp profile forbids the namespaces (run with a Chrome seccomp profile to turn it back on).
      sandbox: bool("BROWSER_SANDBOX", true),
      windowWidth: int("BROWSER_WINDOW_WIDTH", 1280, { min: 800, max: 3840 }),
      windowHeight: int("BROWSER_WINDOW_HEIGHT", 800, { min: 600, max: 2160 }),
      // B2: remove a stale Chrome profile lock that names ANOTHER hostname (an older container of this app). Only safe
      // when the profile directory is used by this one app alone (the compose volume); off by default.
      reclaimForeignLock: bool("BROWSER_RECLAIM_FOREIGN_LOCK", false),
    }),
    reader: Object.freeze({
      minIntervalMs: int("READER_MIN_INTERVAL_MS", 900, { min: 0 }),
      jitterMs: int("READER_JITTER_MS", 600, { min: 0 }),
      pauseEvery: int("READER_PAUSE_EVERY", 20, { min: 0 }),
      pauseMinMs: int("READER_PAUSE_MIN_MS", 60_000, { min: 0 }),
      pauseMaxMs: int("READER_PAUSE_MAX_MS", 120_000, { min: 0 }),
      timeoutMs: int("READER_TIMEOUT_MS", 30_000, { min: 1000 }),
      maxRetries: int("READER_MAX_RETRIES", 5, { min: 0, max: 20 }),
      // B6: this many 403 answers in a row (different channels: a channel is never re-read after a 403) = Discord is
      // refusing the ACCOUNT, not one channel: every read stops until the owner checks the account.
      maxConsecutive403: int("READER_MAX_CONSECUTIVE_403", 5, { min: 1, max: 1000 }),
      // B6 (review 2026-11-24): Discord reads per rolling hour / 24 h. Reaching one pauses the export (a long break)
      // and it continues by itself. 0.3.0: the live monitor's reads (catch-up after a disconnect, unknown-thread
      // lookups, structure repair) count against the SAME caps, so the total never goes past them.
      exportMaxPerHour: int("READER_EXPORT_MAX_PER_HOUR", 1000, { min: 1, max: 100_000 }),
      exportMaxPerDay: int("READER_EXPORT_MAX_PER_DAY", 8000, { min: 1, max: 1_000_000 }),
      // The export leaves this much of the caps to the live monitor (so a long export never blocks the catch-up of DMs),
      // and the monitor itself takes at most monitorMax of them (so a long catch-up never blocks an export).
      monitorReservePerHour: int("READER_MONITOR_RESERVE_PER_HOUR", 100, { min: 0, max: 100_000 }),
      monitorReservePerDay: int("READER_MONITOR_RESERVE_PER_DAY", 800, { min: 0, max: 1_000_000 }),
      monitorMaxPerHour: int("READER_MONITOR_MAX_PER_HOUR", 500, { min: 0, max: 100_000 }),
      monitorMaxPerDay: int("READER_MONITOR_MAX_PER_DAY", 4000, { min: 0, max: 1_000_000 }),
    }),
    // R1 catch-up: newest-first like the official client (before=, 50 per page), pagesPerTurn pages of one channel
    // before the next channel gets its turn (DMs first, then watched channels, then the rest).
    // lowSharePercent (review 2026-11-27): the reads for UNWATCHED server channels (their catch-up and their thread
    // lookups) stop at this share of the monitor's hourly / daily reads, so DMs and watched channels always have room.
    catchup: Object.freeze({
      pageSize: int("CATCHUP_PAGE_SIZE", 50, { min: 10, max: 100 }),
      pagesPerTurn: int("CATCHUP_PAGES_PER_TURN", 4, { min: 1, max: 100 }),
      idleMs: int("CATCHUP_IDLE_MS", 30_000, { min: 100 }),
      lowSharePercent: int("CATCHUP_LOW_SHARE_PERCENT", 60, { min: 0, max: 100 }),
    }),
    // Store-all must never fill the disk silently. Below pauseFreeBytes free (or above maxDbBytes of database), messages
    // of unwatched server channels are no longer stored (DMs, group DMs and watched channels still are); below
    // stopFreeBytes nothing new is stored. Live messages still show in the Live feed (marked "tidak disimpan"); the
    // Akun page, a health event and the Live page say so. checkEveryMs = how often the numbers are read.
    storage: Object.freeze({
      pauseFreeBytes: int("STORAGE_PAUSE_FREE_BYTES", 10 * 1024 ** 3, { min: 0 }),
      stopFreeBytes: int("STORAGE_STOP_FREE_BYTES", 3 * 1024 ** 3, { min: 0 }),
      maxDbBytes: int("STORAGE_MAX_DB_BYTES", 40 * 1024 ** 3, { min: 0 }),
      checkEveryMs: int("STORAGE_CHECK_EVERY_MS", 60_000, { min: 200 }),
    }),
    media: Object.freeze({
      maxBytes: int("MEDIA_MAX_BYTES", 50 * 1024 * 1024, { min: 1024 }),
      concurrency: int("MEDIA_CONCURRENCY", 2, { min: 1, max: 8 }),
      timeoutMs: int("MEDIA_TIMEOUT_MS", 60_000, { min: 1000 }),
    }),
    exporter: Object.freeze({
      pageSize: int("EXPORT_PAGE_SIZE", 500, { min: 50, max: 5000 }),
      minFreeBytes: int("EXPORT_MIN_FREE_BYTES", 2 * 1024 * 1024 * 1024, { min: 0 }),
      // Default length of the optional recent-days scope.
      defaultDays: int("EXPORT_DEFAULT_DAYS", 7, { min: 1, max: 3650 }),
      conversationDelayMinMs: int("EXPORT_CONVERSATION_DELAY_MIN_MS", Math.min(2_000, conversationDelayMaxMs), { min: 0, max: conversationDelayMaxMs }),
      conversationDelayMaxMs,
    }),
    ai: Object.freeze({
      baseUrl: str("AI_BASE_URL", "").replace(/\/+$/, ""),
      apiKey: str("AI_API_KEY", ""),
      // When set, every office-gateway request goes through this unix socket (the local end of the SSH tunnel to
      // jala's claude-servers); AI_BASE_URL then only supplies the scheme + path prefix.
      socketPath: str("AI_SOCKET_PATH", ""),
      timeoutMs: int("AI_TIMEOUT_MS", 5 * 60 * 1000, { min: 1000 }),
      leadFilterSeedFile: path.resolve(str("LEAD_FILTER_SEED_FILE", "./seed/lead_filter_seed.json")),
    }),
    // B4: the lead catcher shares the office AI gateway (jala's own key and quota) and must never starve jala's lead
    // pipeline: hard caps on AI calls (every real gateway call counts, failed ones too), and a pause after gateway
    // errors that doubles up to the max. 0 = no AI calls at all.
    leads: Object.freeze({
      maxCallsPerHour: int("LEADS_AI_MAX_PER_HOUR", 30, { min: 0, max: 10_000 }),
      maxCallsPerDay: int("LEADS_AI_MAX_PER_DAY", 200, { min: 0, max: 100_000 }),
      backoffBaseMs: int("LEADS_AI_BACKOFF_MS", 60_000, { min: 1000, max: 24 * 3600_000 }),
      backoffMaxMs: int("LEADS_AI_BACKOFF_MAX_MS", 30 * 60_000, { min: 1000, max: 24 * 3600_000 }),
      judgeTimeoutMs: int("LEADS_AI_TIMEOUT_MS", 3 * 60_000, { min: 1000, max: 30 * 60_000 }),
    }),
    truckEnabled: bool("TRUCK_ENABLED", false),
  });
}

const config = load();
export default config;
