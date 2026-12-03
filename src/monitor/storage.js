// R1 (0.3.0): the storage guard. Store-all keeps every message of every server, so the database grows with the
// account's servers; it must never fill the disk silently. Every checkEveryMs the guard reads the free space of the
// data volume, the database size and what Solo keeps on disk, and decides:
//   ok     everything is stored
//   pause  free space < pauseFreeBytes, or the database > maxDbBytes: messages of UNWATCHED server channels are not
//          stored any more (DMs, group DMs and watched channels still are)
//   stop   free space < stopFreeBytes: nothing new is stored
// Live messages that are not stored still reach the Live feed ("not stored"). Every change of state is a
// health_event row and a websocket push; the Account page shows the numbers and the state.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import config from "../config.js";
import { q } from "../db/pool.js";
import log from "../log.js";

const slog = log.child("[storage]");

/** The guard's decision from the numbers (pure). */
export function storageState({ freeBytes, dbBytes }, limits = config.storage) {
  if (Number.isFinite(freeBytes) && limits.stopFreeBytes > 0 && freeBytes < limits.stopFreeBytes) return { state: "stop", reason: "disk_low" };
  if (Number.isFinite(freeBytes) && limits.pauseFreeBytes > 0 && freeBytes < limits.pauseFreeBytes) return { state: "pause", reason: "disk_low" };
  if (Number.isFinite(dbBytes) && limits.maxDbBytes > 0 && dbBytes > limits.maxDbBytes) return { state: "pause", reason: "db_cap" };
  return { state: "ok", reason: null };
}

export class StorageGuard extends EventEmitter {
  constructor({ hub = null, dataDir = config.dataDir, limits = config.storage, measure = null } = {}) {
    super();
    this.hub = hub;
    this.dataDir = dataDir;
    this.limits = { ...config.storage, ...limits };
    this._measure = measure; // tests: () => ({ freeBytes, dbBytes, ... })
    this.state = "ok";
    this.reason = null;
    this.snapshotData = null;
    this.skipped = 0; // messages not stored since the guard last left "ok"
    this._timer = null;
  }

  noteSkipped() {
    this.skipped += 1;
  }

  async measure() {
    if (this._measure) return this._measure();
    let freeBytes = null;
    let totalBytes = null;
    try {
      const st = fs.statfsSync(this.dataDir);
      freeBytes = Number(st.bavail) * Number(st.bsize);
      totalBytes = Number(st.blocks) * Number(st.bsize);
    } catch {
      freeBytes = null;
    }
    const { rows } = await q(
      `SELECT pg_database_size(current_database())::bigint AS db,
              pg_total_relation_size('message')::bigint AS messages_bytes,
              (SELECT CASE WHEN c.reltuples > 200000 THEN c.reltuples::bigint ELSE (SELECT count(*) FROM message) END
                 FROM pg_class c WHERE c.relname = 'message' AND c.relkind = 'r')::bigint AS messages,
              (SELECT COALESCE(sum(stored_bytes), 0) FROM media WHERE status = 'done')::bigint AS media_bytes,
              (SELECT count(*) FROM media WHERE status = 'done')::bigint AS media_files,
              (SELECT COALESCE(sum(zip_bytes), 0) FROM export_job WHERE status = 'done')::bigint AS export_bytes`
    );
    const r = rows[0];
    return {
      freeBytes,
      totalBytes,
      dbBytes: Number(r.db),
      messageBytes: Number(r.messages_bytes),
      messages: Number(r.messages),
      mediaBytes: Number(r.media_bytes),
      mediaFiles: Number(r.media_files),
      exportBytes: Number(r.export_bytes),
    };
  }

  /** Read the numbers now and apply the decision. */
  async check() {
    let numbers;
    try {
      numbers = await this.measure();
    } catch (error) {
      slog.warn("storage numbers unreadable", { error: error?.message });
      return this.snapshot();
    }
    const { state, reason } = storageState(numbers, this.limits);
    const previous = this.state;
    this.snapshotData = { ...numbers, at: new Date().toISOString() };
    if (state !== previous) {
      this.state = state;
      this.reason = reason;
      if (state === "ok") this.skipped = 0;
      const detail = { state, previous, reason, freeBytes: numbers.freeBytes, dbBytes: numbers.dbBytes };
      (state === "ok" ? slog.info : slog.warn)("storage guard changed", detail);
      await q("INSERT INTO health_event (kind, detail) VALUES ('storage', $1)", [JSON.stringify(detail)]).catch(() => {});
      this.emit("change", this.snapshot());
      this.hub?.broadcast("storage", this.snapshot());
    }
    this.reason = reason;
    return this.snapshot();
  }

  /** The numbers, read again when older than maxAgeMs (the Account page asks; the timer keeps the decision current). */
  async fresh(maxAgeMs = 10_000) {
    const at = this.snapshotData?.at ? Date.parse(this.snapshotData.at) : 0;
    if (Date.now() - at > maxAgeMs) return this.check();
    return this.snapshot();
  }

  snapshot() {
    return {
      state: this.state,
      reason: this.reason,
      skipped: this.skipped,
      limits: { ...this.limits },
      storeAll: config.discord.storeAllMessages,
      ...(this.snapshotData || {}),
    };
  }

  start() {
    this.check().catch(() => {});
    this._timer = setInterval(() => this.check().catch(() => {}), this.limits.checkEveryMs);
    this._timer.unref?.();
  }

  stop() {
    clearInterval(this._timer);
  }
}
