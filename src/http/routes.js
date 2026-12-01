import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import express from "express";
import { changePassword, getOwner, login, logout } from "../auth/auth-service.js";
import config, { APP_NAME, APP_VERSION } from "../config.js";
import { q } from "../db/pool.js";
import { describeAi, saveAiSettings } from "../leads/ai-client.js";
import { createFilter, deleteFilter, listFilters, updateFilter } from "../leads/ai-filters.js";
import { getFilterHit, getLead, listFilterHits, listLeads } from "../leads/catcher.js";
import { getLeadFilter, replaceLeadFilter } from "../leads/filter-store.js";
import { mediaAbsPath } from "../media/media.js";
import { listWatch, loadWatch, setWatch } from "../monitor/watch.js";
import { getAccount, isDbId } from "../store/discord-store.js";
import {
  accessHelp,
  asyncRoute,
  clearedSessionCookie,
  clientIp,
  HttpError,
  requireAuth,
  sessionCookie,
} from "./middleware.js";

/** Errors from the export runner -> HTTP (with the estimate / block attached when there is one). */
const exportError = (error) => {
  if (error instanceof HttpError) return error;
  if (error?.status) return new HttpError(error.status, error.code, { ...(error.estimate ? { estimate: error.estimate } : {}), ...(error.block ? { block: error.block } : {}) });
  return error;
};

// a Discord id from a request (it must fit Postgres' bigint)
const SNOWFLAKE = { test: isDbId };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROW_ID = /^\d{1,18}$/;

export function buildApi({ session, monitor, ingest, exporter, catcher, hub, claudeAccounts, storage = null, unblockReader = async () => null }) {
  const api = express.Router();
  api.use(express.json({ limit: "512kb" }));

  // ---------- auth (the only unauthenticated routes) ----------
  api.post(
    "/auth/login",
    asyncRoute(async (req, res) => {
      const { username, password } = req.body || {};
      if (typeof username !== "string" || typeof password !== "string" || username.length > 64 || password.length > 256) {
        throw new HttpError(400, "invalid_input");
      }
      const { token, expiresAt } = await login({ username, password, ip: clientIp(req), userAgent: req.get("user-agent") });
      res.setHeader("Set-Cookie", sessionCookie(token, expiresAt));
      res.json({ ok: true, username: username.trim(), expiresAt, idleMinutes: config.auth.idleMinutes });
    })
  );

  api.get(
    "/auth/state",
    asyncRoute(async (_req, res) => {
      // access: the addresses the app answers on (B5: the login page warns when it was opened another way).
      res.json({ ownerConfigured: Boolean(await getOwner()), app: APP_NAME, version: APP_VERSION, access: accessHelp() });
    })
  );

  api.use(requireAuth);
  api.use("/claude/accounts", claudeAccounts.api);

  api.get(
    "/auth/me",
    asyncRoute(async (req, res) => {
      const owner = await getOwner();
      res.json({ username: owner?.username || null, expiresAt: req.session.expiresAt, idleMinutes: config.auth.idleMinutes });
    })
  );

  api.post(
    "/auth/logout",
    asyncRoute(async (req, res) => {
      await logout(req.sessionToken);
      hub.closeSessions((c) => c.idHash === req.session.idHash);
      res.setHeader("Set-Cookie", clearedSessionCookie());
      res.json({ ok: true });
    })
  );

  api.post(
    "/auth/password",
    asyncRoute(async (req, res) => {
      const { currentPassword, newPassword } = req.body || {};
      await changePassword({ currentPassword, newPassword, sessionIdHash: req.session.idHash, ip: clientIp(req) });
      hub.closeSessions((c) => c.idHash !== req.session.idHash);
      res.json({ ok: true });
    })
  );

  // ---------- status / health ----------
  api.get(
    "/status",
    asyncRoute(async (_req, res) => {
      const account = await getAccount();
      const { rows: counts } = await q(
        `SELECT (SELECT count(*) FROM guild WHERE present)::int AS guilds,
                (SELECT count(*) FROM guild WHERE NOT present)::int AS guilds_lost,
                (SELECT count(*) FROM channel WHERE kind IN ('dm', 'group_dm') AND deleted_at IS NULL AND closed_at IS NULL
                    AND NOT message_request AND NOT spam)::int AS dms,
                (SELECT count(*) FROM channel WHERE kind IN ('dm', 'group_dm') AND deleted_at IS NULL AND closed_at IS NULL
                    AND (message_request OR spam))::int AS dm_requests,
                (SELECT count(*) FROM channel WHERE kind = 'guild' AND deleted_at IS NULL)::int AS channels,
                (SELECT count(*) FROM relationship WHERE type = 1)::int AS friends,
                (SELECT count(*) FROM watch)::int AS watched,
                (SELECT CASE WHEN c.reltuples > 200000 THEN c.reltuples::bigint ELSE (SELECT count(*) FROM message) END
                   FROM pg_class c WHERE c.relname = 'message' AND c.relkind = 'r')::bigint AS messages`
      );
      const { rows: lost } = await q(
        "SELECT id::text, name, lost_at, lost_reason FROM guild WHERE NOT present ORDER BY lost_at DESC NULLS LAST LIMIT 20"
      );
      const filter = await getLeadFilter();
      res.json({
        app: { name: APP_NAME, version: APP_VERSION, testMode: config.testMode },
        account: {
          discordUserId: account.discord_user_id || null,
          username: account.username || null,
          globalName: account.global_name || null,
          firstConnectedAt: account.first_connected_at || null,
          lastLoginAt: account.last_login_at || null,
          lastReadyAt: account.last_ready_at || null,
        },
        connection: session.snapshot(),
        lastEventAt: ingest.lastEventAt ? new Date(ingest.lastEventAt).toISOString() : null,
        counts: { ...counts[0], messages: Number(counts[0].messages) },
        lostGuilds: lost,
        backfill: monitor.backfillStats,
        ai: await describeAi(),
        leadFilter: filter.ok ? { version: filter.filter.version, model: filter.filter.model, effort: filter.filter.effort } : { error: filter.error },
        leadsProblem: catcher.lastProblem,
        leads: await catcher.status().catch(() => null),
        readerBlock: session.reader.blocked || null,
        readBudget: session.reader.budgetUsage(),
        exportDefaults: { days: config.exporter.defaultDays },
        truckEnabled: config.truckEnabled,
        // 0.3.0: store-all + its storage guard, big servers, the catch-up, unknown-thread lookups
        storage: storage ? await storage.fresh().catch(() => storage.snapshot()) : null,
        monitor: {
          storeAll: ingest.storeAll,
          bigServers: (await monitor.bigServers?.status().catch(() => null)) || null,
          catchup: (await monitor.catchup?.status().catch(() => null)) || null,
          threads: monitor.resolveStats || null,
          notStored: ingest.counters.notStored,
          editsStored: ingest.counters.editsStored,
        },
      });
    })
  );

  api.get(
    "/health/events",
    asyncRoute(async (req, res) => {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
      const { rows } = await q("SELECT id, at, kind, detail FROM health_event ORDER BY id DESC LIMIT $1", [limit]);
      res.json(rows);
    })
  );

  // ---------- Discord connection ----------
  api.post(
    "/discord/login",
    asyncRoute(async (_req, res) => {
      const result = await session.startLogin({ onFrame: (buffer) => hub.broadcastBinary(buffer) });
      res.json(result);
    })
  );
  api.post("/discord/login/cancel", (_req, res) => res.json({ ok: session.cancelLogin() }));
  api.post(
    "/discord/realtime/start",
    asyncRoute(async (_req, res) => {
      try {
        res.json(await session.startRealtime({ reason: "owner" }));
      } catch (error) {
        throw new HttpError(409, error.code || "realtime_start_failed");
      }
    })
  );
  api.post(
    "/discord/realtime/stop",
    asyncRoute(async (_req, res) => {
      res.json(await session.stopRealtime({ reason: "owner", closeBrowser: true }));
    })
  );
  // B3: "Coba sekarang" while the monitor waits for the network or for its next restart.
  api.post(
    "/discord/realtime/retry",
    asyncRoute(async (_req, res) => {
      try {
        res.json(await session.retryNow());
      } catch (error) {
        throw new HttpError(409, error.code || "realtime_start_failed");
      }
    })
  );
  // B6: the owner checked the account after Discord refused it: reads (export, backfill) may run again.
  api.post(
    "/discord/reader/unblock",
    asyncRoute(async (_req, res) => {
      const was = await unblockReader();
      res.json({ ok: true, was });
    })
  );

  // ---------- structure / watch / feed ----------
  api.get(
    "/structure",
    asyncRoute(async (_req, res) => {
      const { rows: guilds } = await q(
        "SELECT id::text, name, member_count, large, present, lost_at FROM guild ORDER BY present DESC, name NULLS LAST, id"
      );
      const subscribed = new Set(session.tap?.subscribedGuilds || []);
      for (const g of guilds) {
        g.needsSubscription = (g.member_count ?? 0) > config.discord.largeGuildMemberThreshold;
        g.subscribed = subscribed.has(g.id);
      }
      const { rows: channels } = await q(
        `SELECT id::text, guild_id::text, parent_id::text, type, name, position FROM channel
          WHERE kind = 'guild' AND deleted_at IS NULL ORDER BY position NULLS LAST, id`
      );
      // R3: DMs / group DMs for the watch picker (the Direct Messages panel; requests and spam flagged)
      const { rows: dms } = await q(
        `SELECT c.id::text, c.type, c.name, c.recipient_ids::text[] AS recipient_ids, c.last_message_id::text,
                c.message_request, c.spam,
                (SELECT string_agg(COALESCE(u.global_name, u.username), ', ') FROM discord_user u WHERE u.id = ANY(c.recipient_ids)) AS recipient_names
           FROM channel c WHERE c.kind IN ('dm', 'group_dm') AND c.deleted_at IS NULL AND c.closed_at IS NULL
          ORDER BY c.last_message_id DESC NULLS LAST LIMIT 500`
      );
      res.json({ guilds, channels, dms, watch: listWatch(), filters: await listFilters(), largeThreshold: config.discord.largeGuildMemberThreshold });
    })
  );

  api.get("/watch", (_req, res) => res.json(listWatch()));
  api.put(
    "/watch",
    asyncRoute(async (req, res) => {
      const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 1000) : null;
      if (!items) throw new HttpError(400, "items_required");
      const list = await setWatch(items);
      monitor.bigServers?.kick("watch_change");
      hub.broadcast("watch.changed", list);
      res.json(list);
    })
  );

  /**
   * The Live feed (0.3.0: every stored message). Filters: kind = dm (DMs + group DMs) | watched ("dipantau saja":
   * watched channels, their threads, watched DMs); guildId = one server; channelId = one channel (+ its threads).
   */
  api.get(
    "/feed",
    asyncRoute(async (req, res) => {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
      const before = SNOWFLAKE.test(String(req.query.before || "")) ? String(req.query.before) : null;
      const channelId = SNOWFLAKE.test(String(req.query.channelId || "")) ? String(req.query.channelId) : null;
      const guildId = SNOWFLAKE.test(String(req.query.guildId || "")) ? String(req.query.guildId) : null;
      const kind = ["dm", "watched"].includes(req.query.kind) ? req.query.kind : null;
      const params = [limit];
      const where = ["m.source IN ('realtime', 'backfill')"];
      if (before) {
        params.push(before);
        where.push(`m.id < $${params.length}`);
      }
      // review 2026-11-27: the channel sets are listed first and passed as an array, so Postgres can read them through
      // the (channel_id, id) index instead of scanning the newest messages of every server for a quiet channel
      if (channelId) {
        const { rows: threads } = await q("SELECT id::text FROM channel WHERE parent_id = $1", [channelId]);
        params.push([channelId, ...threads.map((r) => r.id)]);
        where.push(`m.channel_id = ANY($${params.length}::bigint[])`);
      }
      if (guildId) {
        params.push(guildId);
        where.push(`m.guild_id = $${params.length}`);
      }
      if (kind === "dm") where.push("m.guild_id IS NULL");
      if (kind === "watched") {
        const { rows: watchedIds } = await q(
          "SELECT channel_id::text AS id FROM watch UNION SELECT c.id::text FROM channel c JOIN watch w ON w.channel_id = c.parent_id"
        );
        params.push(watchedIds.map((r) => r.id));
        where.push(`m.channel_id = ANY($${params.length}::bigint[])`);
      }
      const { rows } = await q(
        `SELECT m.raw, m.source, m.deleted_at, m.guild_id::text AS guild_id FROM message m WHERE ${where.join(" AND ")} ORDER BY m.id DESC LIMIT $1`,
        params
      );
      const items = [];
      for (const r of rows) {
        const raw = r.guild_id && !r.raw.guild_id ? { ...r.raw, guild_id: r.guild_id } : r.raw;
        items.push({ ...(await ingest.feedItem(raw)), source: r.source, deleted: Boolean(r.deleted_at) });
      }
      res.json(items);
    })
  );

  // ---------- monitoring settings (0.3.0) ----------
  api.get(
    "/settings/monitor",
    asyncRoute(async (_req, res) => {
      res.json({ storeAll: ingest.storeAll, bigServers: (await monitor.bigServers?.status()) || null, storage: storage?.snapshot() || null });
    })
  );
  api.put(
    "/settings/monitor",
    asyncRoute(async (req, res) => {
      if (typeof req.body?.bigServers !== "boolean") throw new HttpError(400, "invalid_settings");
      if (!monitor.bigServers) throw new HttpError(409, "not_available");
      const status = await monitor.bigServers.setEnabled(req.body.bigServers);
      hub.broadcast("bigservers", status);
      res.json({ storeAll: ingest.storeAll, bigServers: status });
    })
  );

  // ---------- custom AI filters (R3) ----------
  const filterError = (error) => {
    if (error instanceof HttpError) return error;
    if (error?.status) return new HttpError(error.status, error.code || "invalid");
    if (error?.code === "23514") return new HttpError(400, "filter_invalid_input");
    return error;
  };
  api.get("/ai-filters", asyncRoute(async (_req, res) => res.json(await listFilters())));
  api.post(
    "/ai-filters",
    asyncRoute(async (req, res) => {
      try {
        res.json(await createFilter(req.body || {}));
      } catch (error) {
        throw filterError(error);
      }
    })
  );
  api.put(
    "/ai-filters/:id",
    asyncRoute(async (req, res) => {
      if (!ROW_ID.test(req.params.id)) throw new HttpError(400, "invalid_id");
      let updated;
      try {
        updated = await updateFilter(req.params.id, req.body || {});
      } catch (error) {
        throw filterError(error);
      }
      if (!updated) throw new HttpError(404, "not_found");
      res.json(updated);
    })
  );
  api.delete(
    "/ai-filters/:id",
    asyncRoute(async (req, res) => {
      if (!ROW_ID.test(req.params.id)) throw new HttpError(400, "invalid_id");
      const ok = await deleteFilter(req.params.id);
      if (!ok) throw new HttpError(404, "not_found");
      await loadWatch(); // its assignments are gone
      res.json({ ok });
    })
  );
  api.get(
    "/filter-hits",
    asyncRoute(async (req, res) => {
      res.json(
        await listFilterHits({
          view: String(req.query.view || "matched"),
          filterId: req.query.filterId,
          status: req.query.status,
          limit: req.query.limit,
          beforeId: req.query.before,
        })
      );
    })
  );
  api.post(
    "/filter-hits/:id/status",
    asyncRoute(async (req, res) => {
      if (!ROW_ID.test(req.params.id)) throw new HttpError(400, "invalid_id");
      try {
        if (!(await catcher.setFilterHitStatus(req.params.id, req.body?.status))) throw new HttpError(404, "not_found");
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(error.status || 400, error.code || "invalid");
      }
      res.json(await getFilterHit(req.params.id));
    })
  );
  api.post(
    "/filter-hits/:id/retry",
    asyncRoute(async (req, res) => {
      if (!ROW_ID.test(req.params.id)) throw new HttpError(400, "invalid_id");
      res.json({ ok: await catcher.retryFilterHit(req.params.id) });
    })
  );

  // ---------- export ----------
  api.get("/export", asyncRoute(async (_req, res) => res.json(await exporter.list())));
  api.post(
    "/export/estimate",
    asyncRoute(async (req, res) => {
      try {
        res.json(await exporter.estimate(req.body || {}));
      } catch (error) {
        throw exportError(error);
      }
    })
  );
  api.post(
    "/export",
    asyncRoute(async (req, res) => {
      try {
        res.json(await exporter.create(req.body || {}));
      } catch (error) {
        throw exportError(error);
      }
    })
  );
  api.get(
    "/export/:id",
    asyncRoute(async (req, res) => {
      if (!UUID.test(req.params.id)) throw new HttpError(400, "invalid_id");
      const job = await exporter.get(req.params.id);
      if (!job) throw new HttpError(404, "not_found");
      res.json(job);
    })
  );
  api.post(
    "/export/:id/cancel",
    asyncRoute(async (req, res) => {
      if (!UUID.test(req.params.id)) throw new HttpError(400, "invalid_id");
      res.json({ ok: await exporter.cancel(req.params.id) });
    })
  );
  api.post(
    "/export/:id/resume",
    asyncRoute(async (req, res) => {
      if (!UUID.test(req.params.id)) throw new HttpError(400, "invalid_id");
      try {
        res.json({ ok: await exporter.resume(req.params.id, req.body?.mode) });
      } catch (error) {
        throw exportError(error);
      }
    })
  );
  api.delete(
    "/export/:id",
    asyncRoute(async (req, res) => {
      if (!UUID.test(req.params.id)) throw new HttpError(400, "invalid_id");
      try {
        res.json({ ok: await exporter.remove(req.params.id) });
      } catch (error) {
        if (error.status) throw new HttpError(error.status, error.code);
        throw error;
      }
    })
  );
  api.get(
    "/export/:id/download",
    asyncRoute(async (req, res) => {
      if (!UUID.test(req.params.id)) throw new HttpError(400, "invalid_id");
      let job = await exporter.get(req.params.id);
      if (!job?.zip_name) throw new HttpError(404, "not_ready");
      const openZip = (item) => {
        const file = item?.zip_name && exporter.zipPathFor(item);
        return file ? fs.promises.open(file, "r").catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        }) : null;
      };
      let handle = await openZip(job);
      if (!handle) {
        // The download can race with publication and cleanup of a newer ZIP.
        job = await exporter.get(req.params.id);
        handle = await openZip(job);
      }
      if (!handle) throw new HttpError(404, "file_missing");
      const name = /^[A-Za-z0-9._-]{1,120}$/.test(job.zip_name || "") ? job.zip_name : "discord-export.zip";
      try {
        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
        res.setHeader("Content-Length", String((await handle.stat()).size));
        res.setHeader("Cache-Control", "no-store");
        await pipeline(handle.createReadStream(), res).catch(() => {});
      } finally {
        await handle.close().catch(() => {});
      }
    })
  );

  // ---------- leads (mini-jala) ----------
  api.get(
    "/leads",
    asyncRoute(async (req, res) => {
      res.json(await listLeads({ view: String(req.query.view || "approved"), limit: req.query.limit, beforeId: req.query.before, status: req.query.status }));
    })
  );
  api.post(
    "/leads/:id/status",
    asyncRoute(async (req, res) => {
      if (!/^\d{1,18}$/.test(req.params.id)) throw new HttpError(400, "invalid_id");
      try {
        if (!(await catcher.setStatus(req.params.id, req.body?.status))) throw new HttpError(404, "not_found");
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(error.status || 400, error.code || "invalid");
      }
      res.json(await getLead(req.params.id));
    })
  );
  api.post(
    "/leads/:id/retry",
    asyncRoute(async (req, res) => {
      if (!/^\d{1,18}$/.test(req.params.id)) throw new HttpError(400, "invalid_id");
      res.json({ ok: await catcher.retry(req.params.id) });
    })
  );
  api.post("/leads/:id/truck", (_req, res) => res.status(501).json({ error: "truck_not_available" }));

  // ---------- settings ----------
  api.get("/settings/ai", asyncRoute(async (_req, res) => res.json(await describeAi())));
  api.put(
    "/settings/ai",
    asyncRoute(async (req, res) => {
      try {
        res.json(await saveAiSettings(req.body || {}));
      } catch (error) {
        throw new HttpError(error.status || 400, error.code || "invalid_settings");
      }
    })
  );
  api.get(
    "/settings/filter",
    asyncRoute(async (_req, res) => {
      const filter = await getLeadFilter();
      if (!filter.ok) return res.json({ ok: false, error: filter.error, detail: filter.detail });
      const f = filter.filter;
      return res.json({ ok: true, version: f.version, model: f.model, effort: f.effort, textChars: f.text.length, updatedAt: f.updatedAt, firstLine: f.text.split("\n")[0].slice(0, 200) });
    })
  );
  api.put(
    "/settings/filter",
    asyncRoute(async (req, res) => {
      const result = await replaceLeadFilter(req.body?.seed ?? req.body);
      if (!result.ok) throw new HttpError(400, result.error, { detail: result.detail });
      res.json(result);
    })
  );

  return api;
}

/** Media files (owner only). Served with a strict type map; anything that could run in a browser is a download. */
export function mediaHandler() {
  const INLINE = {
    png: "image/png",
    jpg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    mp4: "video/mp4",
    webm: "video/webm",
    mp3: "audio/mpeg",
    ogg: "audio/ogg",
    wav: "audio/wav",
  };
  return (req, res) => {
    const { dir, file } = req.params;
    const m = /^([0-9a-f]{64})\.([a-z0-9]{1,8})$/.exec(file || "");
    if (!m || dir !== m[1].slice(0, 2)) return res.status(404).end();
    let abs;
    try {
      abs = mediaAbsPath(m[1], m[2]);
    } catch {
      return res.status(404).end();
    }
    if (!fs.existsSync(abs)) return res.status(404).end();
    const type = INLINE[m[2]];
    res.setHeader("Content-Type", type || "application/octet-stream");
    if (!type) res.setHeader("Content-Disposition", "attachment");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("Cache-Control", "private, max-age=86400, immutable");
    return pipeline(fs.createReadStream(abs), res).catch(() => {});
  };
}
