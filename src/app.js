// Composition root: builds every part and wires them. main.js starts it; tests start it in-process.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import { getOwner } from "./auth/auth-service.js";
import config from "./config.js";
import { migrate } from "./db/migrate.js";
import { closeDb, q } from "./db/pool.js";
import { DiscordSession } from "./engine/session.js";
import { ExportRunner } from "./export/runner.js";
import { createClaudeAccounts } from "./http/claude-accounts.js";
import { csrfGuard, errorHandler, hostGuard, requireAuth, securityHeaders } from "./http/middleware.js";
import { buildApi, mediaHandler } from "./http/routes.js";
import { Catcher } from "./leads/catcher.js";
import { ensureLeadFilterSeeded } from "./leads/filter-store.js";
import log from "./log.js";
import { BigServers } from "./monitor/big-servers.js";
import { Catchup, STORE_ALL_SINCE_SETTING } from "./monitor/catchup.js";
import { Ingest } from "./monitor/ingest.js";
import { Monitor } from "./monitor/monitor.js";
import { StorageGuard } from "./monitor/storage.js";
import { loadWatch } from "./monitor/watch.js";
import { getAccount, saveAccountIdentity } from "./store/discord-store.js";
import { deleteSetting, getSetting, setSetting } from "./store/settings.js";
import { createHub } from "./ws/hub.js";

export const REALTIME_SETTING = "realtime"; // { desired: running | stopped } (S3: the owner's choice survives a restart)
export const READER_BLOCK_SETTING = "reader_block"; // B6: Discord refused the account / IP; reads stay stopped
export const READER_FORGIVEN_SETTING = "reader_forgiven_403"; // channels of a lifted "403s in a row" block
export const READER_BUDGET_SETTING = "reader_budget"; // export reads per minute (rolling hour / 24 h budget)

export async function createApp({
  sessionOptions = {},
  autoStart = config.discord.autoStartRealtime,
  catcherOptions = {},
  bigServerOptions = {},
  catchupOptions = {},
  storageOptions = {},
} = {}) {
  for (const dir of [config.dataDir, config.profileDir, config.mediaDir, config.exportDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  await migrate();
  await ensureLeadFilterSeeded();
  await loadWatch();
  // R1: the moment store-all started on this install (unwatched channels are never caught up from before it).
  if (config.discord.storeAllMessages && !(await getSetting(STORE_ALL_SINCE_SETTING))) {
    await setSetting(STORE_ALL_SINCE_SETTING, { at: new Date().toISOString() });
  }

  const hub = createHub();
  const claudeAccounts = createClaudeAccounts();
  const session = new DiscordSession({
    getAccount: async () => ({ discordUserId: (await getAccount()).discord_user_id || null }),
    saveIdentity: (user) => saveAccountIdentity(user),
    ...sessionOptions,
  });
  const storage = new StorageGuard({ hub, ...storageOptions });
  const bigServers = new BigServers({ session, hub, ...bigServerOptions });
  await bigServers.load();
  const catchup = new Catchup({ session, hub, storage, bigServersInScope: () => bigServers.enabled, ...catchupOptions });
  const ingest = new Ingest({ hub, storage, catchup });
  catchup.setIngest(ingest);
  const monitor = new Monitor({ session, ingest, hub, catchup, bigServers });
  const exporter = new ExportRunner({ session, hub });
  const catcher = new Catcher({ hub, ingest, ...catcherOptions });
  storage.start();
  monitor.start();
  catcher.start();
  hub.snapshotProviders.set("storage", () => storage.snapshot());
  session.on("login.status", (status) => hub.broadcast("login.status", status));
  hub.snapshotProviders.set("status.connection", () => session.snapshot());

  // S3: the owner's start / stop is remembered (a restart, a crash or a container recreate keeps it).
  session.on("desired", ({ desired, reason }) => {
    setSetting(REALTIME_SETTING, { desired, reason, at: new Date().toISOString() }).catch((error) =>
      log.warn("could not save the monitoring choice", { error })
    );
  });

  // B6: Discord refused the account / IP: every read stopped (export, backfill), persisted, shown on Account.
  const savedBlock = await getSetting(READER_BLOCK_SETTING);
  if (savedBlock?.code) {
    session.reader.setBlocked(savedBlock);
    log.warn("Discord reads stay stopped: the account was flagged before this start", savedBlock);
  }
  session.reader.forgive((await getSetting(READER_FORGIVEN_SETTING))?.channels || []);
  // B6: the export read budget survives a restart (else a crash loop could read past it).
  session.reader.restoreBudget(await getSetting(READER_BUDGET_SETTING));
  const saveBudget = () => setSetting(READER_BUDGET_SETTING, session.reader.budgetSnapshot()).catch(() => {});
  const budgetTimer = setInterval(saveBudget, 60_000);
  budgetTimer.unref();
  session.reader.onAccountFlag = (block) => {
    setSetting(READER_BLOCK_SETTING, block).catch((error) => log.error("could not save the reader block", { error }));
    q("INSERT INTO health_event (kind, detail) VALUES ('account_restricted', $1)", [JSON.stringify(block)]).catch(() => {});
    hub.broadcast("reader.blocked", block);
    hub.broadcast("status.connection", session.snapshot());
  };
  const unblockReader = async () => {
    const was = session.reader.clearBlock();
    await deleteSetting(READER_BLOCK_SETTING);
    if (was?.kind === "consecutive_403") await setSetting(READER_FORGIVEN_SETTING, { channels: session.reader.forgiven403.slice(-500) });
    if (was) {
      await q("INSERT INTO health_event (kind, detail) VALUES ('reader_unblocked', $1)", [JSON.stringify({ was })]).catch(() => {});
      log.info("Discord reads allowed again by the owner", { was });
    }
    hub.broadcast("status.connection", session.snapshot());
    exporter.kick();
    catchup.kick();
    return was;
  };

  // Login screencast input from the owner's browser (validated in the screencast module).
  hub.on("login.input", async (data) => session.loginInput(data.events));
  hub.on("login.watch", async () => {
    session.replayLoginFrame();
  });

  const app = express();
  app.disable("x-powered-by");
  if (config.trustProxy) app.set("trust proxy", /^\d+$/.test(config.trustProxy) ? Number(config.trustProxy) : config.trustProxy);
  app.set("etag", false);
  app.use(securityHeaders);
  app.use(hostGuard);
  app.use("/api", csrfGuard, buildApi({ session, monitor, ingest, exporter, catcher, hub, claudeAccounts, storage, unblockReader }));
  app.get("/media/:dir/:file", requireAuth, mediaHandler());
  if (fs.existsSync(config.webDir)) {
    app.use(express.static(config.webDir, { index: false, maxAge: "1h" }));
    app.get(/^\/(?!api\/|media\/|ws$).*/, (_req, res) => res.sendFile(path.join(config.webDir, "index.html")));
  }
  app.use((_req, res) => res.status(404).json({ error: "not_found" }));
  app.use(errorHandler);

  const server = http.createServer(app);
  server.on("upgrade", (req, socket, head) => hub.handleUpgrade(req, socket, head));
  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000; // receiving a request (downloads are responses: not limited by this)
  hub.start();

  async function listen(port = config.port, host = config.host) {
    await new Promise((resolve) => server.listen(port, host, resolve));
    const address = server.address();
    log.info("listening", { host: address.address, port: address.port });
    if (!(await getOwner())) log.warn("no owner yet: run `node scripts/set-owner.js` to create the login");
    await exporter.resumeOnBoot();
    const account = await getAccount();
    const choice = await getSetting(REALTIME_SETTING).catch(() => null);
    if (autoStart && account.discord_user_id && choice?.desired !== "stopped") {
      session.startRealtime({ reason: "boot" }).catch((error) => log.warn("realtime auto-start failed", { error: error?.code }));
    } else if (account.discord_user_id && choice?.desired === "stopped") {
      log.info("monitoring stays stopped (the owner pressed Stop)", { since: choice.at || null });
    }
    return address;
  }

  let closing = null;
  /**
   * B2: stop in an order that lets Chrome close cleanly (its profile is written and unlocked): nothing new starts,
   * the export is parked for a resume, Chrome closes, THEN the HTTP server (an open ZIP download would otherwise hold
   * server.close() until the force-exit and Chrome would be killed), then the DB.
   */
  function close() {
    if (closing) return closing;
    closing = (async () => {
      hub.closeAll();
      catcher.stop();
      monitor.stop();
      storage.stop();
      await claudeAccounts.close();
      await exporter.shutdown().catch((error) => log.warn("export shutdown failed", { error }));
      clearInterval(budgetTimer);
      await saveBudget();
      await session.shutdown().catch((error) => log.warn("session shutdown failed", { error }));
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        setTimeout(() => server.closeAllConnections?.(), 2000).unref();
      });
      await closeDb();
    })();
    return closing;
  }

  return { app, server, hub, session, ingest, monitor, exporter, catcher, storage, catchup, bigServers, listen, close, q, unblockReader };
}
