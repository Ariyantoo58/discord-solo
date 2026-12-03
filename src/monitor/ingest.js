// The realtime ingest: gateway dispatches -> DB -> live feed. Structure (guilds, channels, threads, DMs, users,
// relationships) is always kept current. 0.3.0: EVERY incoming message is stored (DMs, group DMs, every server
// channel, threads, forum posts; MONITOR_STORE_ALL=false = DMs + watched channels only, as 0.2.0), unless the
// storage guard says the disk is nearly full. Read-only: nothing here ever writes to Discord.
// Shapes follow upstream discord-gateway-fetcher-service.js (READY: guilds[].properties, private_channels with
// recipient_ids + users, relationships) and discord-large-server-recovery-service.js (passive updates), plus
// READY's data_mode "partial" guilds (partial_updates) and READY_SUPPLEMENTAL's lazy_private_channels.
import { EventEmitter } from "node:events";
import config from "../config.js";
import { q } from "../db/pool.js";
import log from "../log.js";
import { avatarUrl, collectMessageMedia, guildIconUrl, queueMedia } from "../media/media.js";
import {
  bumpChannelLastMessage,
  channelKind,
  getAccount,
  getMessageRaw,
  guildHasChannels,
  markChannelDeleted,
  markGuildChannelsDeletedExcept,
  markGuildLost,
  markGuildsLostExcept,
  markMessageDeleted,
  markPrivateChannelClosed,
  markPrivateChannelsClosedExcept,
  mergeGuildRoles,
  needsForumStarter,
  removeRelationship,
  reopenPrivateChannel,
  replaceRelationships,
  touchAccountReady,
  upsertChannels,
  upsertGuilds,
  upsertMessages,
  upsertRelationships,
  upsertUsers,
} from "../store/discord-store.js";
import { channelInfo, forgetName, isWatchedSync, noteThreadParent, userName, watchInfo } from "./watch.js";

const ilog = log.child("[ingest]");

export const PASSIVE_EVENTS = new Set(["PASSIVE_UPDATE_V1", "PASSIVE_UPDATE_V2", "CHANNEL_UNREAD_UPDATE"]);
const HELD_MAX_CHANNELS = 200;
const HELD_MAX_PER_CHANNEL = 50;
const HELD_TTL_MS = 10 * 60_000;

/** Channels (id + newest message id) a passive dispatch announces (upstream passiveUpdateChannels). */
export function passiveUpdateChannels(event, data = {}) {
  const listed =
    event === "PASSIVE_UPDATE_V2"
      ? data?.updated_channels
      : event === "CHANNEL_UNREAD_UPDATE"
        ? data?.channel_unread_updates
        : data?.channels;
  return (Array.isArray(listed) ? listed : [])
    .filter((c) => c?.id && /^\d{15,22}$/.test(`${c.last_message_id ?? ""}`))
    .map((c) => ({ channelId: String(c.id), lastMessageId: String(c.last_message_id) }));
}

const isPrivateKind = (kind) => kind === "dm" || kind === "group_dm";

export class Ingest extends EventEmitter {
  /**
   * @param {object} deps
   * @param {object} [deps.hub]
   * @param {{ state: string }} [deps.storage]   the storage guard ("ok" | "pause" | "stop")
   * @param {{ recordGaps: Function, recordPassive: Function }} [deps.catchup]  gaps are recorded INSIDE the dispatch
   *   chain, so a gap is measured before any later live message is stored (a live message must never hide a gap)
   * @param {boolean} [deps.storeAll]
   */
  constructor({ hub, storage = null, catchup = null, storeAll = config.discord.storeAllMessages } = {}) {
    super();
    this.hub = hub;
    this.storage = storage;
    this.catchup = catchup;
    this.storeAll = storeAll;
    this.selfId = null;
    this.lastEventAt = null;
    this.counters = { dispatches: 0, stored: 0, notStored: 0, editsStored: 0, unknownChannels: 0 };
    this._chain = Promise.resolve();
    this._readyPrivateIds = null; // private channel ids of the last READY, until its READY_SUPPLEMENTAL
    this._held = new Map(); // channelId -> [{ message, source, opts, at }] (store-all off: waiting for the thread lookup)
    this._unavailableAtReady = new Set(); // servers READY listed as unavailable (an outage): caught up when they come
    // Review 2026-11-27: servers whose messages may not have streamed (a big server before its op 37, a server Discord
    // sent a passive update for): guildId -> channel ids that already had their first live message since. The first
    // live message of each channel records a gap up to it (what came between the last passive update and the
    // subscription is read, never hidden by that live message).
    this._passiveGuilds = new Map();
  }

  /** Dispatches are applied strictly in order (a MESSAGE_UPDATE never overtakes its MESSAGE_CREATE). */
  handle(event) {
    this.lastEventAt = event.receivedAt || Date.now();
    this.counters.dispatches += 1;
    this._chain = this._chain
      .then(() => this._apply(event))
      .catch((error) => ilog.error("dispatch failed", { t: event.t, error }));
    return this._chain;
  }

  async _apply({ t, d }) {
    switch (t) {
      case "READY":
        return this._ready(d);
      case "READY_SUPPLEMENTAL":
        return this._readySupplemental(d);
      case "GUILD_CREATE":
        return this._guildCreate(d);
      case "GUILD_UPDATE":
        await upsertGuilds([d]);
        forgetName("g", d?.id);
        return undefined;
      case "GUILD_DELETE":
        return this._guildDelete(d);
      case "CHANNEL_CREATE":
      case "CHANNEL_UPDATE":
      case "THREAD_UPDATE":
        if (d?.parent_id && [10, 11, 12].includes(d.type)) noteThreadParent(d.id, d.parent_id);
        await upsertChannels([d]);
        forgetName("c", d?.id);
        // a channel created now: everything in it arrives live
        if (t === "CHANNEL_CREATE" && d?.id) this.catchup?.noteCovered?.([String(d.id)]);
        if (isPrivateKind(channelKind(d?.type))) this.hub?.broadcast("dm.changed", { id: String(d.id), closed: false });
        return undefined;
      case "CHANNEL_DELETE":
      case "THREAD_DELETE":
        return this._channelDelete(d);
      case "THREAD_CREATE":
        return this._threadCreate(d);
      case "THREAD_LIST_SYNC":
        for (const th of d?.threads || []) noteThreadParent(th.id, th.parent_id);
        await upsertChannels(d?.threads || [], { guildId: d?.guild_id });
        // active threads Solo may not have known at READY (e.g. after a server was opened): what they got while away
        await this.catchup
          ?.recordGaps(
            (d?.threads || []).map((th) => String(th?.id)),
            { reason: "sync" }
          )
          .catch((error) => ilog.warn("synced thread gaps not recorded", { error }));
        return undefined;
      case "MESSAGE_CREATE":
        return this._messageCreate(d, "realtime", { live: true });
      case "MESSAGE_UPDATE":
        return this._messageUpdate(d);
      case "MESSAGE_DELETE":
        return this._messageDelete(d?.id, d?.channel_id);
      case "MESSAGE_DELETE_BULK":
        for (const id of d?.ids || []) await this._messageDelete(id, d?.channel_id);
        return undefined;
      case "RELATIONSHIP_ADD":
      case "RELATIONSHIP_UPDATE":
        if (d?.user) await upsertUsers([d.user]);
        await upsertRelationships([d]);
        return undefined;
      case "RELATIONSHIP_REMOVE":
        if (d?.id) await removeRelationship(String(d.id));
        return undefined;
      default:
        if (PASSIVE_EVENTS.has(t)) {
          const passive = { event: t, guildId: d?.guild_id ? String(d.guild_id) : null, channels: passiveUpdateChannels(t, d) };
          // the gap is measured here, in dispatch order (before a later live message could hide it)
          await this.catchup?.recordPassive(passive).catch((error) => ilog.warn("passive gap not recorded", { error }));
          // not streaming: what comes after this update and before the server streams again is read on its first
          // live message per channel
          if (passive.guildId) this._passiveGuilds.set(passive.guildId, new Set());
          this.emit("passive", passive);
        }
        return undefined;
    }
  }

  async _ready(d) {
    // a fresh session: messages received before this moment are "before" (catch-up bounds for channels found later)
    this.catchup?.beginSession?.(new Date());
    this._passiveGuilds = new Map();
    const user = d?.user || {};
    this.selfId = user.id ? String(user.id) : null;
    await touchAccountReady(user);
    const users = [user, ...(d?.users || [])];
    for (const r of d?.relationships || []) if (r?.user) users.push(r.user);
    await upsertUsers(users);

    // S15: a READY without a guilds list says nothing about the servers (never "every server lost").
    const listedGuilds = Array.isArray(d?.guilds) ? d.guilds : null;
    const guilds = (listedGuilds || []).filter((g) => !g?.unavailable);
    this._unavailableAtReady = new Set((listedGuilds || []).filter((g) => g?.unavailable && g?.id).map((g) => String(g.id)));
    const memberRoles = new Map();
    (d?.merged_members || []).forEach((members, i) => {
      const guildId = d.guilds?.[i]?.id; // merged_members is aligned with READY's guilds array (unfiltered)
      const mine = Array.isArray(members) ? members.find((m) => String(m?.user_id) === this.selfId) : null;
      if (guildId && mine) memberRoles.set(String(guildId), Array.isArray(mine.roles) ? mine.roles.map(String) : []);
    });
    const partial = guilds.filter((g) => g?.data_mode === "partial");
    const full = guilds.filter((g) => g?.data_mode !== "partial");
    await upsertGuilds(full, memberRoles);
    await upsertGuilds(partial, memberRoles, { partial: true });
    const media = [];
    const channelIds = [];
    const deletedWhileAway = [];
    const missingStructure = [];
    for (const g of guilds) {
      const guildId = String(g.id);
      if (g?.data_mode === "partial") {
        // The client sent its cached guild versions: only what changed since then is here.
        const pu = g.partial_updates || {};
        await upsertChannels(pu.channels || [], { guildId });
        for (const c of pu.channels || []) if (c?.id) channelIds.push(String(c.id));
        for (const id of pu.deleted_channel_ids || []) {
          await markChannelDeleted(String(id));
          deletedWhileAway.push(String(id));
        }
        await mergeGuildRoles(guildId, Array.isArray(pu.roles) ? pu.roles : [], Array.isArray(pu.deleted_role_ids) ? pu.deleted_role_ids : []);
        if (!(await guildHasChannels(guildId))) missingStructure.push(guildId);
      } else {
        await upsertChannels(g.channels || [], { guildId });
        for (const c of g.channels || []) if (c?.id) channelIds.push(String(c.id));
        // A full guild lists every channel: one Solo has that is not listed was deleted while Solo was away.
        if (Array.isArray(g.channels)) deletedWhileAway.push(...(await markGuildChannelsDeletedExcept(guildId, g.channels.map((c) => String(c.id)))));
      }
      for (const th of g.threads || []) {
        noteThreadParent(th.id, th.parent_id);
        if (th?.id) channelIds.push(String(th.id));
      }
      await upsertChannels(g.threads || [], { guildId });
      const icon = guildIconUrl(guildId, g.properties?.icon ?? g.icon);
      if (icon) media.push({ url: icon, kind: "icon" });
      forgetName("g", guildId);
    }
    for (const id of deletedWhileAway) forgetName("c", id);
    const privateChannels = Array.isArray(d?.private_channels) ? d.private_channels : [];
    await upsertChannels(privateChannels);
    for (const c of privateChannels) if (c?.id) channelIds.push(String(c.id));
    this._readyPrivateIds = Array.isArray(d?.private_channels) ? new Set(privateChannels.map((c) => String(c.id))) : null;
    await replaceRelationships(d?.relationships || []);
    for (const u of users) {
      const url = avatarUrl(u?.id, u?.avatar);
      if (url) media.push({ url, kind: "avatar" });
    }
    await queueMedia(media);

    let lost = [];
    if (listedGuilds) {
      const presentIds = listedGuilds.map((g) => String(g.id));
      lost = await markGuildsLostExcept(presentIds, "missing_from_ready");
      for (const g of lost) this._guildLost(g, "missing_from_ready");
    }
    // R1: what each channel got while Solo was away, measured now (no later live message is stored yet).
    await this.catchup?.recordGaps(channelIds, { reason: "ready" }).catch((error) => ilog.warn("ready gaps not recorded", { error }));
    // big servers do not stream before Discord's client opens them (op 37): their channels' first live messages
    // record a gap (what came between READY / the last passive update and the subscription)
    const { rows: bigRows } = await q("SELECT id::text FROM guild WHERE present AND member_count > $1", [config.discord.largeGuildMemberThreshold]).catch(() => ({ rows: [] }));
    for (const r of bigRows) this._passiveGuilds.set(r.id, new Set());
    ilog.info("READY applied", {
      guilds: guilds.length,
      partialGuilds: partial.length,
      dms: privateChannels.length,
      relationships: (d?.relationships || []).length,
      lost: lost.length,
      channelsDeletedWhileAway: deletedWhileAway.length,
    });
    if (missingStructure.length) this.emit("structure.missing", { guildIds: missingStructure });
    this.emit("ready", { guilds: guilds.length, privateChannels: privateChannels.length, ready: d });
  }

  /**
   * READY_SUPPLEMENTAL: the private channels READY left out (lazy_private_channels). READY + this = every open private
   * channel = the Direct Messages panel (with message / spam requests flagged): a stored one missing from both was closed
   * while Solo was away (on another device). Only when both lists are complete (a READY of this socket was seen and
   * the supplemental carries its list) is anything marked closed.
   */
  async _readySupplemental(d) {
    const lazy = Array.isArray(d?.lazy_private_channels) ? d.lazy_private_channels : null;
    if (lazy?.length) {
      const recipients = [];
      for (const c of lazy) for (const u of Array.isArray(c?.recipients) ? c.recipients : []) recipients.push(u);
      if (recipients.length) await upsertUsers(recipients);
      await upsertChannels(lazy);
    }
    const readyIds = this._readyPrivateIds;
    this._readyPrivateIds = null;
    if (!readyIds || !lazy) return;
    const listed = [...readyIds, ...lazy.map((c) => String(c.id))];
    const closed = await markPrivateChannelsClosedExcept(listed);
    if (closed.length) {
      ilog.info("DMs closed while Solo was away", { count: closed.length });
      for (const id of closed) this.hub?.broadcast("dm.changed", { id, closed: true });
    }
    if (lazy.length) {
      await this.catchup?.recordGaps(lazy.map((c) => String(c.id)), { reason: "ready" }).catch((error) => ilog.warn("lazy DM gaps not recorded", { error }));
    }
    this.emit("ready.supplemental", { lazy: lazy.length, closed: closed.length });
  }

  async _guildCreate(d) {
    if (!d?.id) return;
    const guildId = String(d.id);
    await upsertGuilds([d]);
    await upsertChannels(d.channels || [], { guildId });
    for (const th of d.threads || []) noteThreadParent(th.id, th.parent_id);
    await upsertChannels(d.threads || [], { guildId });
    const ids = [...(d.channels || []), ...(d.threads || [])].map((c) => String(c?.id)).filter((v) => /^\d+$/.test(v));
    if (this._unavailableAtReady.delete(guildId)) {
      // unavailable at READY (a Discord outage), back now: what it got while Solo was away is caught up
      await this.catchup?.recordGaps(ids, { reason: "guild" }).catch((error) => ilog.warn("server gaps not recorded", { error }));
    } else {
      // a server joined now: everything from here arrives live (its older history is not "incoming")
      this.catchup?.noteCovered?.(ids);
    }
    if (Number(d.member_count) > config.discord.largeGuildMemberThreshold) this._passiveGuilds.set(guildId, new Set());
  }

  async _guildDelete(d) {
    if (!d?.id) return;
    if (d.unavailable) {
      await this._healthEvent("guild_unavailable", { guildId: String(d.id) });
      return;
    }
    const lost = await markGuildLost(String(d.id), "removed");
    if (lost) this._guildLost(lost, "removed");
  }

  /** A private channel is closed (it stays: a new message reopens it); a server channel / thread is deleted. */
  async _channelDelete(d) {
    if (!d?.id) return;
    const id = String(d.id);
    let kind = Number.isInteger(d.type) ? channelKind(d.type) : null;
    if (!kind) kind = (await channelInfo(id))?.kind || null;
    if (isPrivateKind(kind)) {
      if (await markPrivateChannelClosed(id)) this.hub?.broadcast("dm.changed", { id, closed: true });
    } else {
      await markChannelDeleted(id);
    }
    forgetName("c", id);
  }

  _guildLost(guild, reason) {
    ilog.warn("server lost", { guildId: guild.id, reason });
    this._healthEvent("guild_lost", { guildId: guild.id, name: guild.name, reason }).catch(() => {});
    this.hub?.broadcast("guild.lost", { id: guild.id, name: guild.name, reason, at: new Date().toISOString() });
    this.emit("guild.lost", guild);
  }

  async _healthEvent(kind, detail) {
    await q("INSERT INTO health_event (kind, detail) VALUES ($1, $2)", [kind, JSON.stringify(detail)]);
  }

  async _threadCreate(d) {
    if (!d?.id) return;
    if (d.parent_id) noteThreadParent(d.id, d.parent_id);
    await upsertChannels([d]);
    forgetName("c", d.id);
    const starter = d.first_message;
    const needsStarter = String(starter?.id) !== String(d.id) && d.parent_id
      && [15, 16].includes((await channelInfo(d.parent_id))?.type);
    if (d.newly_created) {
      this.catchup?.noteCovered?.([String(d.id)]);
      if (needsStarter) {
        await this.catchup?.recordGaps([String(d.id)], { reason: "forum_starter" }).catch((error) => ilog.warn("forum starter lookup not queued", { error }));
      }
    } else {
      // an existing thread Solo is told about now (the account was added to it): what it got before is caught up
      await this.catchup?.recordGaps([String(d.id)], { reason: "thread" }).catch((error) => ilog.warn("thread gaps not recorded", { error }));
    }
    this.emit("thread.create", d);
    if (starter) {
      await this._messageCreate({ ...starter, guild_id: starter.guild_id ?? d.guild_id }, "realtime", {
        live: true,
        thread: needsStarter ? null : d,
      });
    }
  }

  /**
   * Should this message be stored? DMs, group DMs and watched channels always (unless the disk is nearly full);
   * every other server channel when store-all is on and the storage guard allows it.
   */
  async _decide(m) {
    const channelId = String(m.channel_id);
    const info = await watchInfo(channelId);
    const dm = !m.guild_id;
    const guard = this.storage?.state || "ok";
    let store;
    let notStored = null;
    if (dm || info.watched) {
      store = guard !== "stop";
      if (!store) notStored = "storage";
    } else if (!this.storeAll) {
      store = false;
    } else {
      store = guard === "ok";
      if (!store) notStored = "storage";
    }
    return { store, notStored, dm, ...info };
  }

  _hold(m, source, opts) {
    const id = String(m.channel_id);
    const now = Date.now();
    for (const [key, list] of this._held) if (now - list[0].at > HELD_TTL_MS) this._held.delete(key);
    if (!this._held.has(id) && this._held.size >= HELD_MAX_CHANNELS) return;
    const list = this._held.get(id) || [];
    if (list.length >= HELD_MAX_PER_CHANNEL) return;
    list.push({ message: m, source, opts, at: now });
    this._held.set(id, list);
  }

  /**
   * Store one message (live, a backfilled one, a thread's first message, or the edited version of one Solo never had)
   * and fan it out: live feed, media queue, lead catcher / AI filters. source: realtime | backfill.
   */
  async _messageCreate(m, source, { live = false, thread = null, edit = false, resolved = false } = {}) {
    if (!m?.id || !m.channel_id) return null;
    const channelId = String(m.channel_id);
    let info = await channelInfo(channelId);
    let unknownGuildChannel = false;
    if (!m.guild_id) {
      if (!info) {
        // A DM the app has not seen yet (CHANNEL_CREATE usually comes first): a minimal row keeps the feed readable.
        const other = m.author && String(m.author.id) !== this.selfId ? [m.author] : [];
        await upsertChannels([{ id: m.channel_id, type: m.channel_type === 3 ? 3 : 1, recipients: other }]);
        info = await channelInfo(channelId);
      } else if (info.closed_at && live && !edit) {
        // R2 (d): a NEW message in a closed DM puts it back in the Direct Messages panel (an edit of an old message
        // or a caught-up older one does not: Discord reopens a DM on a new message only).
        if (await reopenPrivateChannel(channelId)) this.hub?.broadcast("dm.changed", { id: channelId, closed: false });
        info = await channelInfo(channelId);
      }
    } else if (!info) {
      unknownGuildChannel = true;
    }
    const decision = await this._decide(m);
    if (unknownGuildChannel && !resolved) {
      // A thread (or channel) Solo never saw: its parent is looked up with ONE paced read (monitor), then this
      // message is decided again (watched parent -> leads / AI filters, "watched only", names in the feed).
      this.counters.unknownChannels += 1;
      this.emit("channel.unknown", { channelId, guildId: String(m.guild_id) });
      if (!decision.store) {
        this._hold(m, source, { live, thread, edit });
        return null;
      }
    }
    if (!decision.store) {
      if (decision.notStored === "storage") {
        this.counters.notStored += 1;
        this.storage?.noteSkipped?.();
        if (live) this.hub?.broadcast("feed.message", { ...(await this.feedItem(m, info, decision)), source, notStored: true });
        return "storage";
      }
      return null;
    }
    if (live && !edit && !resolved && !thread && m.guild_id) await this._afterPassive(m);
    const users = [m.author, ...(m.mentions || [])].filter(Boolean);
    if (users.length) await upsertUsers(users);
    const { inserted } = await upsertMessages([m], source);
    await bumpChannelLastMessage(channelId, String(m.id));
    await queueMedia(collectMessageMedia(m));
    if (inserted > 0) {
      this.counters.stored += 1;
      if (edit) this.counters.editsStored += 1;
      const item = await this.feedItem(m, info, decision);
      this.hub?.broadcast("feed.message", { ...item, source });
      this.emit("message", { message: m, info, decision, source, live, thread, selfId: this.selfId, edit });
    }
    return inserted > 0;
  }

  /**
   * The first live message of a channel in a server that may not have been streaming (a big server before Discord's
   * client opened it, or after a passive update): the gap up to this message is recorded BEFORE it is stored, so the
   * messages between the last passive update and the subscription are read, not hidden by it.
   */
  async _afterPassive(m) {
    const seen = this._passiveGuilds.get(String(m.guild_id));
    if (!seen) return;
    const channelId = String(m.channel_id);
    if (seen.has(channelId)) return;
    seen.add(channelId);
    await this.catchup?.recordGaps([channelId], { reason: "subscribed", until: String(m.id) }).catch((error) => ilog.warn("gap before a live message not recorded", { error }));
  }

  async _messageUpdate(d) {
    if (!d?.id) return;
    const stored = await getMessageRaw(String(d.id));
    if (!stored) {
      // R1: an edit of a message Solo never had (posted while Solo was away, or in a channel it did not store then):
      // stored as its edited version when the update carries the whole message (a content edit does; an embed-only
      // refresh has no author / content and is skipped).
      if (d.author?.id && d.channel_id && typeof d.content === "string") {
        await this._messageCreate(d, "realtime", { live: true, edit: true });
      }
      return;
    }
    const merged = { ...stored.raw, ...d };
    await upsertMessages([merged], "realtime");
    await queueMedia(collectMessageMedia(merged));
    this.hub?.broadcast("feed.update", { id: String(d.id), channelId: String(d.channel_id), content: merged.content ?? "", editedAt: merged.edited_timestamp ?? null });
  }

  async _messageDelete(id, channelId) {
    if (!id) return;
    if (await markMessageDeleted(String(id))) {
      this.hub?.broadcast("feed.delete", { id: String(id), channelId: channelId ? String(channelId) : null });
    }
  }

  /**
   * The monitor resolved a channel the ingest did not know (one read of /channels/<id>): messages held for it are
   * decided now, and the ones already stored are decided again (a watched parent: leads / AI filters; new names).
   */
  async onChannelResolved(channelId) {
    const id = String(channelId);
    forgetName("c", id);
    const held = this._held.get(id) || [];
    this._held.delete(id);
    for (const h of held) await this._messageCreate(h.message, h.source, { ...h.opts, resolved: true });
    const info = await channelInfo(id);
    if (!info) return;
    // what it got before its first message reached Solo (a thread created while Solo was away: its first message, a
    // forum post's lead, and the replies before the live one)
    await this.catchup?.recordGaps([id], { reason: "resolved" }).catch((error) => ilog.warn("resolved channel gaps not recorded", { error }));
    const decision = await this._decide({ channel_id: id, guild_id: info.guild_id });
    this.hub?.broadcast("feed.channel", {
      channelId: id,
      channelName: info.name ?? null,
      parentName: info.parent_name ?? null,
      guildName: info.guild_name ?? null,
      kind: info.kind,
      watched: decision.watched,
      rootChannelId: decision.rootChannelId,
    });
    if (!decision.watched) return;
    const { rows } = await q(
      "SELECT raw, source FROM message WHERE channel_id = $1 AND received_at > now() - interval '1 hour' AND deleted_at IS NULL ORDER BY id LIMIT 200",
      [id]
    );
    for (const r of rows) {
      this.emit("message", { message: r.raw, info, decision, source: r.source, live: false, thread: null, selfId: this.selfId, reconsidered: true });
    }
  }

  /** A feed row for the UI (names resolved, content kept raw: the UI renders it as text). */
  async feedItem(m, info = null, decision = null) {
    const ch = info || (await channelInfo(String(m.channel_id)));
    const authorName = m.author?.global_name || m.author?.username || (m.author?.id ? await userName(String(m.author.id)) : null);
    const kind = ch?.kind ?? (m.guild_id ? "guild" : "dm");
    return {
      id: String(m.id),
      channelId: String(m.channel_id),
      guildId: m.guild_id ? String(m.guild_id) : (ch?.guild_id ?? null),
      channelName: ch?.name ?? null,
      parentName: ch?.parent_name ?? null,
      parentId: ch?.kind === "thread" ? (ch.parent_id ?? null) : null,
      guildName: ch?.guild_name ?? null,
      dmName: isPrivateKind(kind) ? (ch?.name || ch?.recipient_names || null) : null,
      kind,
      watched: decision ? Boolean(decision.watched) : isWatchedSync(String(m.channel_id), ch),
      messageRequest: Boolean(ch?.message_request),
      spam: Boolean(ch?.spam),
      authorId: m.author?.id ? String(m.author.id) : null,
      authorName: authorName || "Unknown",
      authorBot: m.author?.bot === true || Boolean(m.webhook_id),
      content: typeof m.content === "string" ? m.content : "",
      attachments: (m.attachments || []).map((a) => ({ name: a?.filename ?? "file", size: a?.size ?? null })),
      embeds: (m.embeds || []).length,
      forwarded: Array.isArray(m.message_snapshots) && m.message_snapshots.length > 0,
      createdAt: m.timestamp || null,
      // R1: the edit time is part of every row, so the edited label survives a reload
      editedAt: m.edited_timestamp || null,
      self: Boolean(this.selfId && m.author?.id && String(m.author.id) === this.selfId),
    };
  }

  /**
   * Ingest messages read by the catch-up (oldest first) through the same path as live ones. skipped = messages the
   * storage guard did not let in (the catch-up then keeps its place instead of counting them as read).
   */
  async ingestBackfill(messages, { guildId = null } = {}) {
    let stored = 0;
    let skipped = 0;
    for (const m of messages) {
      const withGuild = guildId && !m.guild_id ? { ...m, guild_id: guildId } : m;
      const result = await this._messageCreate(withGuild, "backfill", { live: false });
      if (result === true) stored += 1;
      else if (result === "storage") skipped += 1;
    }
    return { stored, skipped };
  }

  /** A Gateway message or thread deletion may have arrived while a starter lookup was in flight. */
  ingestForumStarter(message, { guildId }) {
    const work = this._chain.then(async () => {
      if (!(await needsForumStarter(message.id))) return { stored: 0, skipped: 0 };
      return this.ingestBackfill([message], { guildId });
    });
    this._chain = work.catch((error) => ilog.error("forum starter ingest failed", { error }));
    return work;
  }

  async accountId() {
    if (this.selfId) return this.selfId;
    const acc = await getAccount();
    return acc.discord_user_id || null;
  }
}
