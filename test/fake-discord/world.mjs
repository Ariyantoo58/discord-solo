// The fake Discord world (test only): one account, its guilds, channels, threads, DMs, users, relationships and
// messages, plus the Discord-shaped serializers REST and the gateway answer with. Built deterministically from a
// seed (see world-seed.mjs); live changes come from the control API.

import { ALL_PERMS, CH, CREDENTIALS, DEFAULT_BASE_TIME, LAZY_GUILD_MEMBERS, MSG_FLAGS, PERMS } from "./constants.mjs";
import { CONTENT_TYPES, kindFromFilename, makeFile, TINY_JPEG, TINY_WEBP } from "./media.mjs";
import { createIdGenerator, createRng, discordTimestamp, snowflakeFromMs } from "./snowflake.mjs";
import { seedWorld } from "./world-seed.mjs";

export { CH, CREDENTIALS, PERMS };

const THREAD_TYPES = new Set([CH.NEWS_THREAD, CH.PUBLIC_THREAD, CH.PRIVATE_THREAD]);
const VOICE_CHANNEL_TYPES = new Set([CH.VOICE, CH.STAGE]);
const MESSAGE_CHANNEL_TYPES = new Set([CH.TEXT, CH.DM, CH.VOICE, CH.GROUP_DM, CH.NEWS, ...THREAD_TYPES]);
const THREAD_PARENT_TYPES = new Set([CH.TEXT, CH.NEWS, CH.FORUM]);

export class WorldError extends Error {
  /**
   * @param {number} status HTTP status
   * @param {object} body Discord-shaped error body
   */
  constructor(status, body) {
    super(body?.message || `world_error_${status}`);
    this.status = status;
    this.body = body;
  }
}

export const ERRORS = Object.freeze({
  unknownChannel: () => new WorldError(404, { message: "Unknown Channel", code: 10003 }),
  unknownGuild: () => new WorldError(404, { message: "Unknown Guild", code: 10004 }),
  unknownMessage: () => new WorldError(404, { message: "Unknown Message", code: 10008 }),
  unknownUser: () => new WorldError(404, { message: "Unknown User", code: 10013 }),
  missingAccess: () => new WorldError(403, { message: "Missing Access", code: 50001 }),
  wrongChannelType: () => new WorldError(400, { message: "Cannot execute action on this channel type", code: 50024 }),
});

const lowerBound = (records, big) => {
  let lo = 0;
  let hi = records.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (records[mid].big < big) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};
const upperBound = (records, big) => {
  let lo = 0;
  let hi = records.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (records[mid].big <= big) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/** The fake world. Rebuildable in place (`build`), so references handed out stay valid across a reset. */
export class World {
  /**
   * @param {{seed?: number, baseTime?: number, origin: string, options?: object}} params
   */
  constructor({ seed = 1, baseTime, origin, options = {} }) {
    this.origin = origin;
    this.options = options;
    this.cdn = null;
    this.build(seed, baseTime);
  }

  /**
   * (Re)build every record from the seed. Ids derive from `baseTime` (default DEFAULT_BASE_TIME, a fixed instant).
   * @param {number} seed
   * @param {number} [baseTime]
   */
  build(seed = 1, baseTime) {
    const started = Date.now();
    this.seed = Number(seed) || 0;
    this.baseTime = Number.isFinite(Number(baseTime)) ? Math.floor(Number(baseTime)) : DEFAULT_BASE_TIME;
    this.users = new Map();
    this.guilds = new Map();
    this.channels = new Map();
    this.attachments = new Map();
    this.relationships = [];
    this.ids = {};
    this.variants = {};
    this.usedIds = new Set();
    this.spaces = 0;
    seedWorld(this, createRng(this.seed));
    for (const guild of this.guilds.values()) {
      guild.baseVersion = guild.version;
      guild.changes = [];
    }
    let maxId = 0n;
    for (const id of this.usedIds) if (id > maxId) maxId = id;
    this.usedIds = null;
    this.live = createIdGenerator({ floor: maxId.toString() });
    this.buildMs = Date.now() - started;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Seeding helpers (used by world-seed.mjs)

  /** A fresh id space (worker/process bits) so ids of different channels never collide. */
  newSpace() {
    this.spaces += 1;
    return this.spaces;
  }

  /**
   * A unique seeded snowflake at `ms` in id space `space`.
   * @param {number} ms
   * @param {number} space
   * @returns {string}
   */
  mintId(ms, space = 0) {
    let id = BigInt(snowflakeFromMs(ms, { worker: space % 32, proc: Math.floor(space / 32) % 32 }));
    if (this.usedIds) {
      while (this.usedIds.has(id)) id += 1n;
      this.usedIds.add(id);
      return id.toString();
    }
    return this.live.next(ms);
  }

  /**
   * Register an attachment descriptor and generate its bytes. Returns the attachment id.
   * @param {{channelId: string, ts: number, filename: string, kind?: string, mode?: string, width?: number,
   *   height?: number, text?: string, declaredSize?: number, externalUrl?: string, flags?: number, id?: string,
   *   description?: string}} spec
   * @returns {string}
   */
  addAttachment(spec) {
    const id = spec.id || this.mintId(spec.ts, 900);
    const kind = spec.kind || kindFromFilename(spec.filename);
    const mode = spec.mode || "cdn";
    let width = spec.width;
    let height = spec.height;
    if (kind === "jpg" || kind === "webp") {
      // Fixed embedded images: the declared size is their real size.
      width = (kind === "jpg" ? TINY_JPEG : TINY_WEBP).width;
      height = (kind === "jpg" ? TINY_JPEG : TINY_WEBP).height;
    } else if ((kind === "png" || kind === "gif") && !width) {
      width = 64;
      height = 48;
    }
    const bytes = mode === "cdn" ? makeFile({ kind, id, width, height, text: spec.text }) : null;
    const isImage = kind === "png" || kind === "jpg" || kind === "gif" || kind === "webp";
    let flags = spec.flags || 0;
    if (/^SPOILER_/.test(spec.filename)) flags |= 8;
    const descriptor = {
      id,
      channelId: spec.channelId,
      filename: spec.filename,
      kind,
      mode,
      width: isImage ? width : undefined,
      height: isImage ? height : undefined,
      contentType: CONTENT_TYPES[kind] || CONTENT_TYPES.bin,
      bytes,
      size: spec.declaredSize ?? (bytes ? bytes.length : 2048),
      flags,
      externalUrl: spec.externalUrl,
      description: spec.description,
    };
    this.attachments.set(id, descriptor);
    return id;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Queries

  get me() {
    return this.users.get(this.ids.me);
  }

  /** @param {string} id */
  getUser(id) {
    return this.users.get(String(id)) || null;
  }

  /** A guild the account is in (removed guilds count as unknown). */
  getGuild(id) {
    const guild = this.guilds.get(String(id));
    return guild && !guild.removed ? guild : null;
  }

  /** Every guild the account is still in. */
  guildList() {
    return [...this.guilds.values()].filter((g) => !g.removed);
  }

  /** @param {string} id */
  getChannel(id) {
    const channel = this.channels.get(String(id));
    return channel && !channel.deleted ? channel : null;
  }

  /** DMs and group DMs (closed ones included: they still exist and can be read by id). */
  privateChannels() {
    return [...this.channels.values()].filter((c) => !c.deleted && (c.kind === "dm" || c.kind === "group_dm"));
  }

  /** The open private channels (READY + READY_SUPPLEMENTAL list exactly these). */
  openPrivateChannels() {
    return this.privateChannels().filter((c) => !c.closed);
  }

  /**
   * The Direct Messages panel as the official client shows it: every open private channel except message requests and
   * spam requests (those are under "Message Requests" / "Spam").
   */
  dmPanel() {
    return this.openPrivateChannels().filter((c) => !c.messageRequest && !c.spam);
  }

  /** Close a DM (the X in the DM list): it leaves the panel; it still exists and a new message reopens it. */
  closeDm(channelId) {
    const channel = this.getChannel(channelId);
    if (!channel || (channel.kind !== "dm" && channel.kind !== "group_dm")) throw ERRORS.unknownChannel();
    channel.closed = true;
    return channel;
  }

  /** Open a closed DM again (on any device, or because of a new message). */
  reopenDm(channelId) {
    const channel = this.getChannel(channelId);
    if (!channel || (channel.kind !== "dm" && channel.kind !== "group_dm")) throw ERRORS.unknownChannel();
    const was = Boolean(channel.closed);
    channel.closed = false;
    channel.lazy = false; // a reopened DM is a recent one: READY lists it again
    return was;
  }

  /**
   * Record a structural change of a guild (its version grows): a client that cached the guild at an older version gets
   * it back in data_mode "partial" with what changed since (partial_updates).
   */
  noteGuildChange(guildId, change) {
    const guild = this.guilds.get(String(guildId));
    if (!guild) return;
    guild.version += 1;
    guild.changes = guild.changes || [];
    guild.changes.push({ version: guild.version, ...change });
  }

  /** The account's permissions in a guild channel (BigInt). DMs: everything. */
  permissionsFor(channel) {
    if (!channel.guildId) return ALL_PERMS;
    const guild = this.guilds.get(channel.guildId);
    if (!guild || guild.removed) return 0n;
    const me = this.ids.me;
    if (guild.ownerId === me) return ALL_PERMS;
    let perms = guild.roles.find((r) => r.id === guild.id)?.permissions || 0n;
    for (const role of guild.roles) if (guild.myRoleIds.includes(role.id)) perms |= role.permissions;
    if (perms & PERMS.ADMINISTRATOR) return ALL_PERMS;
    const target = channel.kind === "thread" ? this.channels.get(channel.parentId) || channel : channel;
    const overwrites = target.overwrites || [];
    const everyone = overwrites.find((o) => o.id === guild.id);
    if (everyone) perms = (perms & ~everyone.deny) | everyone.allow;
    let allow = 0n;
    let deny = 0n;
    for (const o of overwrites) {
      if (o.type === 0 && o.id !== guild.id && guild.myRoleIds.includes(o.id)) {
        allow |= o.allow;
        deny |= o.deny;
      }
    }
    perms = (perms & ~deny) | allow;
    const member = overwrites.find((o) => o.type === 1 && o.id === me);
    if (member) perms = (perms & ~member.deny) | member.allow;
    return perms;
  }

  /** Can the account see this channel (and read it)? */
  canView(channel) {
    if (!channel || channel.deleted) return false;
    if (channel.kind === "dm" || channel.kind === "group_dm") return channel.recipientIds.length > 0;
    const guild = this.guilds.get(channel.guildId);
    if (!guild || guild.removed) return false;
    if (channel.kind === "thread") {
      const parent = this.channels.get(channel.parentId);
      if (!parent || !this.canView(parent)) return false;
      if (channel.type === CH.PRIVATE_THREAD && !channel.memberIds.has(this.ids.me)) return false;
      return true;
    }
    return (this.permissionsFor(channel) & PERMS.VIEW_CHANNEL) !== 0n;
  }

  /**
   * A channel the account may read, or a Discord-shaped error.
   * @param {string} id
   * @returns {object}
   */
  readableChannel(id) {
    const channel = this.channels.get(String(id));
    if (!channel || channel.deleted) throw ERRORS.unknownChannel();
    if (channel.guildId && !this.getGuild(channel.guildId)) throw ERRORS.missingAccess();
    if (!this.canView(channel)) throw ERRORS.missingAccess();
    return channel;
  }

  /** Newest message id of a channel (forums: newest post), or null. */
  lastMessageId(channel) {
    if (channel.type === CH.FORUM) return channel.lastPostId || null;
    const list = channel.messages;
    return list?.length ? list[list.length - 1].id : null;
  }

  /**
   * One message by id (binary search), or null.
   * @param {string} channelId
   * @param {string} messageId
   */
  findMessage(channelId, messageId) {
    const channel = this.channels.get(String(channelId));
    if (!channel?.messages || !/^\d+$/.test(String(messageId))) return null;
    const big = BigInt(messageId);
    const i = lowerBound(channel.messages, big);
    return channel.messages[i]?.big === big ? channel.messages[i] : null;
  }

  /** Ids of a channel's messages, oldest first (test helper). */
  messageIds(channelId) {
    return (this.channels.get(String(channelId))?.messages || []).map((m) => m.id);
  }

  /** An attachment descriptor (bytes, declared size, mode) by id. */
  attachment(id) {
    return this.attachments.get(String(id)) || null;
  }

  /**
   * Discord's message paging: newest first; `before` = the `limit` newest older than X; `after` = the `limit` OLDEST
   * newer than X; `around` = up to limit/2 each side including X; no cursor = the newest `limit`.
   * @param {object} channel
   * @param {{limit: number, before?: string, after?: string, around?: string}} query
   * @returns {object[]} message records, newest first
   */
  listMessages(channel, { limit, before, after, around }) {
    const list = channel.messages || [];
    let slice;
    if (around !== undefined) {
      const i = lowerBound(list, BigInt(around));
      const older = Math.floor(limit / 2);
      slice = [...list.slice(Math.max(0, i - older), i), ...list.slice(i, i + (limit - older))];
    } else if (before !== undefined) {
      const i = lowerBound(list, BigInt(before));
      slice = list.slice(Math.max(0, i - limit), i);
    } else if (after !== undefined) {
      const i = upperBound(list, BigInt(after));
      slice = list.slice(i, i + limit);
    } else {
      slice = list.slice(Math.max(0, list.length - limit));
    }
    return slice.reverse();
  }

  /** Threads of a parent channel the account can see. */
  threadsOf(parent) {
    return (parent.threadIds || []).map((id) => this.channels.get(id)).filter((t) => t && this.canView(t));
  }

  /**
   * GET /channels/:id/threads/search.
   * @param {object} parent
   * @param {{archived?: boolean, sortBy: string, sortOrder: string, limit: number, offset: number,
   *   tagIds?: string[]}} q
   */
  searchThreads(parent, { archived, sortBy, sortOrder, limit, offset, tagIds }) {
    let threads = this.threadsOf(parent);
    if (archived !== undefined) threads = threads.filter((t) => t.threadMeta.archived === archived);
    if (tagIds?.length) threads = threads.filter((t) => t.appliedTags.some((tag) => tagIds.includes(tag)));
    const key = (t) => (sortBy === "creation_time" ? BigInt(t.id) : BigInt(this.lastMessageId(t) || t.id));
    threads.sort((a, b) => {
      const x = key(a);
      const y = key(b);
      const order = x < y ? -1 : x > y ? 1 : 0;
      return sortOrder === "asc" ? order : -order;
    });
    const page = threads.slice(offset, offset + limit);
    const isForum = parent.type === CH.FORUM;
    return {
      threads: page.map((t) => this.serializeThread(t)),
      members: page.filter((t) => t.memberIds.has(this.ids.me)).map((t) => this.threadMember(t)),
      has_more: offset + page.length < threads.length,
      total_results: threads.length,
      first_messages: isForum
        ? page.map((t) => this.findMessage(t.id, t.id)).filter(Boolean).map((m) => this.serializeMessage(m))
        : [],
    };
  }

  /** Active threads of a guild the account can see (GET /guilds/:id/threads/active). */
  activeThreads(guild) {
    const threads = [...this.channels.values()].filter(
      (c) => c.kind === "thread" && c.guildId === guild.id && !c.threadMeta.archived && this.canView(c)
    );
    return {
      threads: threads.map((t) => this.serializeThread(t)),
      members: threads.filter((t) => t.memberIds.has(this.ids.me)).map((t) => this.threadMember(t)),
    };
  }

  /** Pinned messages, newest first. */
  pins(channel) {
    return (channel.messages || []).filter((m) => m.pinned).reverse();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Serializers (Discord shapes)

  /** A public user object. */
  serializeUser(user) {
    const out = {
      id: user.id,
      username: user.username,
      avatar: user.avatar,
      discriminator: "0",
      public_flags: user.bot ? 65536 : 0,
      flags: user.bot ? 65536 : 0,
      banner: null,
      accent_color: null,
      global_name: user.global_name,
      avatar_decoration_data: null,
      collectibles: null,
      display_name_styles: null,
      banner_color: null,
      clan: null,
      primary_guild: null,
    };
    if (user.bot) out.bot = true;
    return out;
  }

  /** The account as GET /users/@me returns it. */
  serializeSelf() {
    const me = this.me;
    return {
      ...this.serializeUser(me),
      mfa_enabled: false,
      locale: "en-US",
      premium_type: 0,
      email: CREDENTIALS.email,
      verified: true,
      phone: null,
      nsfw_allowed: true,
      linked_users: [],
      purchased_flags: 0,
      bio: "",
      authenticator_types: [],
    };
  }

  /** A guild member object for the given user (deterministic joined_at). */
  memberOf(guild, userId) {
    const isMe = userId === this.ids.me;
    const joinedMs = isMe ? guild.joinedAt : guild.createdAt + (Number(BigInt(userId) % 997n) + 1) * 3600000;
    return {
      avatar: null,
      banner: null,
      communication_disabled_until: null,
      flags: 0,
      joined_at: discordTimestamp(joinedMs),
      nick: null,
      pending: false,
      premium_since: null,
      roles: isMe ? [...guild.myRoleIds] : guild.memberRoles?.[userId] || [],
      unusual_dm_activity_until: null,
      mute: false,
      deaf: false,
    };
  }

  /** The descriptor's public attachment object, with a freshly signed URL. */
  serializeAttachment(desc) {
    const signed = this.cdn ? this.cdn.attachmentUrls(desc) : { url: null, proxy_url: null };
    const out = {
      id: desc.id,
      filename: desc.filename,
      size: desc.size,
      url: signed.url,
      proxy_url: signed.proxy_url,
      content_type: desc.contentType,
      content_scan_version: 2,
    };
    if (desc.width) {
      out.width = desc.width;
      out.height = desc.height;
    }
    if (desc.description) out.description = desc.description;
    if (desc.flags) out.flags = desc.flags;
    return out;
  }

  /**
   * A message object. `gateway` adds guild_id / member / channel_type like a dispatch.
   * @param {object} m message record
   * @param {{gateway?: boolean, nested?: boolean}} [options]
   */
  serializeMessage(m, { gateway = false, nested = false } = {}) {
    const channel = this.channels.get(m.channelId);
    const author = this.users.get(m.authorId);
    const out = {
      type: m.type,
      content: m.content,
      mentions: m.mentionIds.map((id) => this.users.get(id)).filter(Boolean).map((u) => this.serializeUser(u)),
      mention_roles: [...m.mentionRoleIds],
      attachments: m.attachmentIds.map((id) => this.attachments.get(id)).filter(Boolean)
        .map((d) => this.serializeAttachment(d)),
      embeds: structuredClone(m.embeds),
      timestamp: discordTimestamp(m.ts),
      edited_timestamp: m.editedTs ? discordTimestamp(m.editedTs) : null,
      flags: m.flags,
      components: structuredClone(m.components),
      id: m.id,
      channel_id: m.channelId,
      author: author ? this.serializeUser(author) : null,
      pinned: m.pinned,
      mention_everyone: m.mentionEveryone,
      tts: false,
    };
    if (m.reactions.length) out.reactions = structuredClone(m.reactions);
    if (m.stickerItems) out.sticker_items = structuredClone(m.stickerItems);
    if (m.poll) out.poll = structuredClone(m.poll);
    if (m.call) out.call = structuredClone(m.call);
    if (m.ref) {
      out.message_reference = { type: m.ref.type, channel_id: m.ref.channelId };
      if (m.ref.messageId) out.message_reference.message_id = m.ref.messageId;
      if (m.ref.guildId) out.message_reference.guild_id = m.ref.guildId;
      if (!nested && (m.type === 19 || m.type === 21)) {
        const target = this.findMessage(m.ref.channelId, m.ref.messageId);
        out.referenced_message = target ? this.serializeMessage(target, { nested: true }) : null;
      }
    }
    if (m.snapshot) {
      const s = m.snapshot;
      out.message_snapshots = [
        {
          message: {
            type: s.type,
            content: s.content,
            embeds: structuredClone(s.embeds),
            attachments: s.attachmentIds.map((id) => this.attachments.get(id)).filter(Boolean)
              .map((d) => this.serializeAttachment(d)),
            timestamp: discordTimestamp(s.ts),
            edited_timestamp: null,
            flags: 0,
            mentions: [],
            mention_roles: [],
            components: [],
          },
        },
      ];
    }
    if (m.threadId) {
      const thread = this.channels.get(m.threadId);
      if (thread && !thread.deleted) out.thread = this.serializeThread(thread);
    }
    if (channel?.kind === "thread" && Number.isInteger(m.position)) out.position = m.position;
    if (gateway) {
      if (channel?.guildId) {
        out.guild_id = channel.guildId;
        const guild = this.guilds.get(channel.guildId);
        if (guild && author) out.member = this.memberOf(guild, author.id);
      }
      if (channel) out.channel_type = channel.type;
    }
    return out;
  }

  /** A thread member object for the account. */
  threadMember(thread) {
    return {
      id: thread.id,
      user_id: this.ids.me,
      join_timestamp: discordTimestamp(thread.joinedAt || thread.threadMeta.createTs),
      flags: 1,
      muted: false,
      mute_config: null,
    };
  }

  /** A thread channel object. */
  serializeThread(t, { withMember = false } = {}) {
    const out = {
      id: t.id,
      type: t.type,
      last_message_id: this.lastMessageId(t),
      flags: t.flags || 0,
      guild_id: t.guildId,
      name: t.name,
      parent_id: t.parentId,
      rate_limit_per_user: 0,
      bitrate: 64000,
      user_limit: 0,
      rtc_region: null,
      owner_id: t.ownerId,
      thread_metadata: {
        archived: t.threadMeta.archived,
        archive_timestamp: discordTimestamp(t.threadMeta.archiveTs),
        auto_archive_duration: t.threadMeta.autoArchiveDuration,
        locked: t.threadMeta.locked,
        create_timestamp: discordTimestamp(t.threadMeta.createTs),
      },
      message_count: Math.max(0, t.messages.length - (t.parentIsForum ? 1 : 0)),
      member_count: t.memberIds.size,
      total_message_sent: t.totalSent ?? t.messages.length,
      member_ids_preview: [...t.memberIds].slice(0, 8),
      applied_tags: [...t.appliedTags],
    };
    if (t.type === CH.PRIVATE_THREAD) out.thread_metadata.invitable = false;
    if (withMember && t.memberIds.has(this.ids.me)) out.member = this.threadMember(t);
    return out;
  }

  /** A guild channel object (READY omits guild_id; REST includes it). */
  serializeGuildChannel(c, { withGuildId = true } = {}) {
    const out = {
      id: c.id,
      type: c.type,
      name: c.name,
      position: c.position,
      parent_id: c.parentId,
      flags: c.flags || 0,
      permission_overwrites: c.overwrites.map((o) => ({
        id: o.id,
        type: o.type,
        allow: o.allow.toString(),
        deny: o.deny.toString(),
      })),
    };
    if (withGuildId) out.guild_id = c.guildId;
    out.nsfw = false;
    if (c.type !== CH.CATEGORY) {
      out.last_message_id = this.lastMessageId(c);
      out.rate_limit_per_user = 0;
      if (c.type !== CH.VOICE) out.topic = c.topic ?? null;
      const pins = this.pins(c);
      if (pins.length) out.last_pin_timestamp = discordTimestamp(pins[0].ts + 60000);
    }
    if (c.type === CH.VOICE) {
      out.bitrate = 64000;
      out.user_limit = 0;
      out.rtc_region = null;
      out.voice_background_display = null;
    }
    if (c.type === CH.FORUM) {
      out.available_tags = c.availableTags.map((t) => ({ ...t }));
      out.default_reaction_emoji = { emoji_id: null, emoji_name: "👍" };
      out.default_thread_rate_limit_per_user = 0;
      out.default_sort_order = null;
      out.default_forum_layout = 0;
      out.template = "";
    }
    return out;
  }

  /** Any channel as GET /channels/:id returns it. */
  serializeChannel(c) {
    if (c.kind === "thread") return this.serializeThread(c, { withMember: true });
    if (c.kind === "dm" || c.kind === "group_dm") return this.serializePrivateChannel(c, { rest: true });
    return this.serializeGuildChannel(c);
  }

  /** A DM / group DM. READY uses recipient_ids; REST uses recipients (user objects). */
  serializePrivateChannel(c, { rest = false } = {}) {
    const out = { id: c.id, type: c.type, last_message_id: this.lastMessageId(c), flags: 0 };
    if (rest) {
      out.recipients = c.recipientIds.map((id) => this.users.get(id)).filter(Boolean)
        .map((u) => this.serializeUser(u));
    } else {
      out.recipient_ids = [...c.recipientIds];
      out.is_spam = Boolean(c.spam);
      out.is_message_request = Boolean(c.messageRequest);
      out.is_message_request_timestamp = c.messageRequest ? discordTimestamp(c.requestTs ?? this.baseTime) : null;
      out.safety_warnings = [];
    }
    if (c.type === CH.GROUP_DM) {
      out.name = c.name;
      out.icon = c.icon;
      out.owner_id = c.ownerId;
    }
    return out;
  }

  /** Roles of a guild (permissions as decimal strings). */
  serializeRoles(guild) {
    return guild.roles.map((r) => ({
      id: r.id,
      name: r.name,
      description: null,
      permissions: r.permissions.toString(),
      position: r.position,
      color: r.color || 0,
      colors: { primary_color: r.color || 0, secondary_color: null, tertiary_color: null },
      hoist: Boolean(r.hoist),
      managed: false,
      mentionable: false,
      icon: null,
      unicode_emoji: null,
      flags: 0,
    }));
  }

  /** The guild properties object (READY `properties`, REST guild body). */
  guildProperties(guild) {
    return {
      id: guild.id,
      name: guild.name,
      icon: guild.icon,
      owner_id: guild.ownerId,
      description: null,
      features: [...guild.features],
      afk_channel_id: null,
      afk_timeout: 300,
      system_channel_id: null,
      system_channel_flags: 0,
      premium_tier: 0,
      splash: null,
      discovery_splash: null,
      banner: null,
      verification_level: 1,
      default_message_notifications: 1,
      explicit_content_filter: 0,
      mfa_level: 0,
      nsfw_level: 0,
      preferred_locale: "en-US",
      max_members: 500000,
      max_video_channel_users: 25,
      vanity_url_code: null,
      premium_progress_bar_enabled: false,
      rules_channel_id: null,
      public_updates_channel_id: null,
      safety_alerts_channel_id: null,
      application_id: null,
      home_header: null,
      hub_type: null,
      latest_onboarding_question_id: null,
      incidents_data: null,
    };
  }

  /** Custom emojis of a guild. */
  serializeEmojis(guild) {
    return guild.emojis.map((e) => ({
      id: e.id,
      name: e.name,
      roles: [],
      require_colons: true,
      managed: false,
      animated: Boolean(e.animated),
      available: true,
    }));
  }

  /**
   * One guild of READY.guilds (user-account shape: `properties`). `cachedVersion` = the version the client says it has
   * cached (IDENTIFY client_state.guild_versions): when the world can tell what changed since then, the guild comes in
   * data_mode "partial": no properties / channels / roles, only partial_updates (changed channels, deleted channel ids).
   */
  readyGuild(guild, { cachedVersion = null } = {}) {
    const channels = guild.channelIds.map((id) => this.channels.get(id)).filter((c) => c && !c.deleted);
    const threads = [...this.channels.values()].filter(
      (c) =>
        c.kind === "thread" &&
        c.guildId === guild.id &&
        !c.deleted &&
        !c.threadMeta.archived &&
        c.memberIds.has(this.ids.me) &&
        this.canView(c)
    );
    const since = Number(cachedVersion);
    const baseVersion = guild.baseVersion ?? guild.version;
    if (Number.isFinite(since) && since >= baseVersion && since <= guild.version) {
      const changes = (guild.changes || []).filter((c) => c.version > since);
      const changedIds = [...new Set(changes.filter((c) => c.type === "channel").map((c) => c.id))];
      const deletedIds = [...new Set(changes.filter((c) => c.type === "channel_delete").map((c) => c.id))];
      return {
        id: guild.id,
        data_mode: "partial",
        version: guild.version,
        partial_updates: {
          channels: changedIds
            .map((id) => this.channels.get(id))
            .filter((c) => c && !c.deleted)
            .map((c) => this.serializeGuildChannel(c, { withGuildId: false })),
          deleted_channel_ids: deletedIds.filter((id) => !changedIds.includes(id) || this.channels.get(id)?.deleted),
          roles: [],
          deleted_role_ids: [],
          emojis: [],
          deleted_emoji_ids: [],
          stickers: [],
          deleted_sticker_ids: [],
        },
        threads: threads.map((t) => this.serializeThread(t, { withMember: true })),
        member_count: guild.memberCount,
        large: guild.large,
        joined_at: discordTimestamp(guild.joinedAt),
        lazy: true,
        premium_subscription_count: 0,
        stage_instances: [],
        guild_scheduled_events: [],
        activity_instances: [],
        application_command_counts: {},
      };
    }
    return {
      id: guild.id,
      properties: this.guildProperties(guild),
      channels: channels.map((c) => this.serializeGuildChannel(c, { withGuildId: false })),
      threads: threads.map((t) => this.serializeThread(t, { withMember: true })),
      roles: this.serializeRoles(guild),
      emojis: this.serializeEmojis(guild),
      stickers: [],
      member_count: guild.memberCount,
      large: guild.large,
      joined_at: discordTimestamp(guild.joinedAt),
      lazy: true,
      data_mode: "full",
      version: guild.version,
      premium_subscription_count: 0,
      stage_instances: [],
      guild_scheduled_events: [],
      activity_instances: [],
      application_command_counts: {},
    };
  }

  /**
   * The READY dispatch body for a new session. guildVersions = IDENTIFY client_state.guild_versions (a client with a
   * guild cache): those guilds come in data_mode "partial". READY lists the open private channels that are not lazy;
   * the lazy ones come in READY_SUPPLEMENTAL (lazy_private_channels).
   * @param {{sessionId: string, resumeGatewayUrl: string, guildVersions?: object}} session
   */
  buildReady({ sessionId, resumeGatewayUrl, guildVersions = null }) {
    const guilds = this.guildList();
    const privateChannels = this.openPrivateChannels().filter((c) => !c.lazy);
    const relationships = this.relationships;
    const userIds = new Set();
    for (const c of this.openPrivateChannels()) for (const id of c.recipientIds) userIds.add(id);
    for (const r of relationships) userIds.add(r.userId);
    userIds.delete(this.ids.me);
    return {
      v: 9,
      user: {
        ...this.serializeUser(this.me),
        email: CREDENTIALS.email,
        verified: true,
        mfa_enabled: false,
        bot: false,
        flags: 0,
        premium_type: 0,
        phone: null,
        nsfw_allowed: true,
        purchased_flags: 0,
        desktop: false,
        mobile: false,
      },
      session_id: sessionId,
      session_type: "normal",
      resume_gateway_url: resumeGatewayUrl,
      guilds: guilds.map((g) => this.readyGuild(g, { cachedVersion: guildVersions?.[g.id] ?? null })),
      private_channels: privateChannels.map((c) => this.serializePrivateChannel(c)),
      relationships: relationships.map((r) => ({
        id: r.userId,
        type: r.type,
        nickname: null,
        since: discordTimestamp(r.since),
        user_id: r.userId,
        is_spam_request: false,
      })),
      users: [...userIds].map((id) => this.users.get(id)).filter(Boolean).map((u) => this.serializeUser(u)),
      merged_members: guilds.map((g) => [{ user_id: this.ids.me, ...this.memberOf(g, this.ids.me) }]),
      read_state: { entries: [], partial: false, version: 1 },
      user_guild_settings: { entries: [], partial: false, version: 1 },
      sessions: [],
      country_code: "ID",
      guild_join_requests: [],
      auth_session_id_hash: "x",
      api_code_version: 1,
      analytics_token: "x",
      experiments: [],
      guild_experiments: [],
      connected_accounts: [],
      notes: {},
      presences: [],
      friend_suggestion_count: 0,
      geo_ordered_rtc_regions: ["singapore", "hongkong", "japan"],
      tutorial: null,
      _trace: ['["gateway-prd-fake-1",{"micros":1000}]'],
    };
  }

  /** READY_SUPPLEMENTAL, minimal: the lazy private channels READY left out. */
  buildReadySupplemental() {
    const guilds = this.guildList();
    return {
      merged_presences: { guilds: guilds.map(() => []), friends: [] },
      merged_members: guilds.map(() => []),
      lazy_private_channels: this.openPrivateChannels()
        .filter((c) => c.lazy)
        .map((c) => this.serializePrivateChannel(c)),
      guilds: guilds.map((g) => ({ id: g.id, voice_states: [], embedded_activities: [], activity_instances: [] })),
      game_invites: [],
      disclose: [],
    };
  }

  /** GET /users/@me/guilds */
  restGuilds({ withCounts = false } = {}) {
    return this.guildList().map((g) => {
      const out = {
        id: g.id,
        name: g.name,
        icon: g.icon,
        banner: null,
        owner: g.ownerId === this.ids.me,
        permissions: this.basePermissions(g).toString(),
        features: [...g.features],
      };
      if (withCounts) {
        out.approximate_member_count = g.memberCount;
        out.approximate_presence_count = Math.max(1, Math.floor(g.memberCount / 7));
      }
      return out;
    });
  }

  /** Guild-level permissions of the account. */
  basePermissions(guild) {
    if (guild.ownerId === this.ids.me) return ALL_PERMS;
    let perms = guild.roles.find((r) => r.id === guild.id)?.permissions || 0n;
    for (const role of guild.roles) if (guild.myRoleIds.includes(role.id)) perms |= role.permissions;
    return perms & PERMS.ADMINISTRATOR ? ALL_PERMS : perms;
  }

  /** GET /guilds/:id */
  restGuild(guild, { withCounts = false } = {}) {
    const out = {
      ...this.guildProperties(guild),
      roles: this.serializeRoles(guild),
      emojis: this.serializeEmojis(guild),
      stickers: [],
      region: "deprecated",
      widget_enabled: false,
      widget_channel_id: null,
      max_presences: null,
      max_stage_video_channel_users: 50,
      premium_subscription_count: 0,
      nsfw: false,
      embed_enabled: false,
      embed_channel_id: null,
    };
    if (withCounts) {
      out.approximate_member_count = guild.memberCount;
      out.approximate_presence_count = Math.max(1, Math.floor(guild.memberCount / 7));
    }
    return out;
  }

  /** GET /users/@me/relationships */
  restRelationships() {
    return this.relationships.map((r) => ({
      id: r.userId,
      type: r.type,
      nickname: null,
      since: discordTimestamp(r.since),
      is_spam_request: false,
      user: this.serializeUser(this.users.get(r.userId)),
    }));
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Live mutations (control API). Each returns what the gateway should dispatch.

  /** Parse mentions out of content the way Discord fills `mentions` / `mention_roles` / `mention_everyone`. */
  parseMentions(content, channel) {
    const mentionIds = [];
    for (const match of String(content).matchAll(/<@!?(\d+)>/g)) {
      if (this.users.has(match[1]) && !mentionIds.includes(match[1])) mentionIds.push(match[1]);
    }
    const guild = channel.guildId ? this.guilds.get(channel.guildId) : null;
    const mentionRoleIds = [];
    for (const match of String(content).matchAll(/<@&(\d+)>/g)) {
      if (guild?.roles.some((r) => r.id === match[1]) && !mentionRoleIds.includes(match[1])) {
        mentionRoleIds.push(match[1]);
      }
    }
    return { mentionIds, mentionRoleIds, mentionEveryone: /@(everyone|here)\b/.test(String(content)) };
  }

  /** The default author of a live message in a channel. */
  defaultAuthor(channel) {
    if (channel.kind === "dm" || channel.kind === "group_dm") return channel.recipientIds[0];
    return this.ids.userCitra;
  }

  /**
   * Store a new message (control API).
   * @param {{channelId: string, authorId?: string, content?: string, embeds?: object[], attachments?: object[],
   *   messageReference?: {messageId: string, channelId?: string, type?: number}, type?: number,
   *   stickerItems?: object[], poll?: object, components?: object[], flags?: number}} input
   * @returns {object} the message record
   */
  createMessage(input) {
    const channel = this.getChannel(input.channelId);
    if (!channel) throw ERRORS.unknownChannel();
    if (!MESSAGE_CHANNEL_TYPES.has(channel.type)) throw ERRORS.wrongChannelType();
    // A new message in a closed DM puts it back in the Direct Messages panel (like the official client shows it).
    if (channel.closed) this.reopenDm(channel.id);
    const authorId = String(input.authorId || this.defaultAuthor(channel));
    if (!this.users.has(authorId)) throw ERRORS.unknownUser();
    const ts = Date.now();
    const id = this.live.next(ts);
    const content = String(input.content ?? "");
    const record = this.newMessageRecord(channel, id, ts, authorId, content, {
      ...this.parseMentions(content, channel),
      type: Number.isInteger(input.type) ? input.type : 0,
      embeds: Array.isArray(input.embeds) ? structuredClone(input.embeds) : [],
      stickerItems: Array.isArray(input.stickerItems) ? structuredClone(input.stickerItems) : null,
      poll: input.poll ? structuredClone(input.poll) : null,
      components: Array.isArray(input.components) ? structuredClone(input.components) : [],
      flags: Number(input.flags) || 0,
    });
    for (const spec of Array.isArray(input.attachments) ? input.attachments : []) {
      record.attachmentIds.push(
        this.addAttachment({ ...spec, filename: String(spec.filename || "file.bin"), channelId: channel.id, ts })
      );
    }
    if (input.messageReference?.messageId) {
      const ref = input.messageReference;
      const refChannelId = String(ref.channelId || channel.id);
      const refChannel = this.channels.get(refChannelId);
      const target = this.findMessage(refChannelId, String(ref.messageId));
      const type = Number(ref.type) === 1 ? 1 : 0;
      record.ref = { type, channelId: refChannelId, messageId: String(ref.messageId), guildId: refChannel?.guildId };
      if (type === 1) {
        record.flags |= MSG_FLAGS.HAS_SNAPSHOT;
        record.content = "";
        record.snapshot = target
          ? {
              type: target.type,
              content: target.content,
              embeds: structuredClone(target.embeds),
              attachmentIds: [...target.attachmentIds],
              ts: target.ts,
            }
          : { type: 0, content: "", embeds: [], attachmentIds: [], ts };
      } else {
        if (!Number.isInteger(input.type)) record.type = 19;
        if (target && target.authorId !== authorId && !record.mentionIds.includes(target.authorId)) {
          record.mentionIds.push(target.authorId);
        }
      }
    }
    this.appendMessage(channel, record);
    return record;
  }

  /** A blank message record. */
  newMessageRecord(channel, id, ts, authorId, content, extra = {}) {
    return {
      id,
      big: BigInt(id),
      channelId: channel.id,
      type: 0,
      authorId,
      content,
      ts,
      editedTs: null,
      attachmentIds: [],
      embeds: [],
      reactions: [],
      pinned: false,
      flags: 0,
      mentionIds: [],
      mentionRoleIds: [],
      mentionEveryone: false,
      ref: null,
      snapshot: null,
      stickerItems: null,
      poll: null,
      threadId: null,
      components: [],
      call: null,
      ...extra,
    };
  }

  /** Append a record to its channel (ids only grow) and keep thread counters right. */
  appendMessage(channel, record) {
    if (channel.kind === "thread") {
      record.position = channel.totalSent ?? channel.messages.length;
      channel.totalSent = (channel.totalSent ?? channel.messages.length) + 1;
      if (channel.threadMeta.archived) {
        // A new message unarchives a thread (archive_timestamp = when the archive status last changed).
        channel.threadMeta.archived = false;
        channel.threadMeta.archiveTs = record.ts;
      }
    }
    channel.messages.push(record);
  }

  /** Edit a message's content (MESSAGE_UPDATE). */
  editMessage(channelId, messageId, { content, embeds } = {}) {
    const record = this.findMessage(channelId, messageId);
    if (!record) throw ERRORS.unknownMessage();
    if (content !== undefined) {
      record.content = String(content);
      Object.assign(record, this.parseMentions(record.content, this.channels.get(record.channelId)));
    }
    if (Array.isArray(embeds)) record.embeds = structuredClone(embeds);
    record.editedTs = Date.now();
    return record;
  }

  /** Delete a message (MESSAGE_DELETE); it disappears from REST. */
  deleteMessage(channelId, messageId) {
    const channel = this.channels.get(String(channelId));
    const record = this.findMessage(channelId, messageId);
    if (!channel || !record) throw ERRORS.unknownMessage();
    channel.messages.splice(channel.messages.indexOf(record), 1);
    return record;
  }

  /**
   * Create a thread (forum post or text-channel thread) with its first message.
   * @param {{parentId: string, name: string, content?: string, authorId?: string, appliedTags?: string[],
   *   type?: number, attachments?: object[]}} input
   * @returns {{thread: object, starter: object, system: object|null}}
   */
  createThread(input) {
    const parent = this.getChannel(input.parentId);
    if (!parent) throw ERRORS.unknownChannel();
    if (!THREAD_PARENT_TYPES.has(parent.type)) throw ERRORS.wrongChannelType();
    const authorId = String(input.authorId || this.ids.userCitra);
    if (!this.users.has(authorId)) throw ERRORS.unknownUser();
    const ts = Date.now();
    const isForum = parent.type === CH.FORUM;
    const id = this.live.next(ts);
    let type = CH.PUBLIC_THREAD;
    if (!isForum && input.type === CH.PRIVATE_THREAD) type = CH.PRIVATE_THREAD;
    else if (parent.type === CH.NEWS) type = CH.NEWS_THREAD;
    const thread = this.newThreadRecord({
      id,
      type,
      guildId: parent.guildId,
      parentId: parent.id,
      name: String(input.name || "thread baru"),
      ownerId: authorId,
      createTs: ts,
      appliedTags: Array.isArray(input.appliedTags) ? input.appliedTags.map(String) : [],
      parentIsForum: isForum,
      memberIds: [authorId],
    });
    this.channels.set(id, thread);
    parent.threadIds.push(id);
    const content = String(input.content ?? "");
    let system = null;
    if (isForum) {
      parent.lastPostId = id;
    } else if (type !== CH.PRIVATE_THREAD) {
      system = this.newMessageRecord(parent, this.live.next(ts), ts, authorId, thread.name, {
        type: 18,
        ref: { type: 0, channelId: id, guildId: parent.guildId },
      });
      this.appendMessage(parent, system);
    }
    const starterId = isForum ? id : this.live.next(ts);
    const mentions = this.parseMentions(content, thread);
    const starter = this.newMessageRecord(thread, starterId, ts, authorId, content, mentions);
    for (const spec of Array.isArray(input.attachments) ? input.attachments : []) {
      starter.attachmentIds.push(
        this.addAttachment({ ...spec, filename: String(spec.filename || "file.bin"), channelId: id, ts })
      );
    }
    this.appendMessage(thread, starter);
    return { thread, starter, system };
  }

  /** A blank thread record. */
  newThreadRecord({ id, type, guildId, parentId, name, ownerId, createTs, appliedTags = [], parentIsForum = false,
    memberIds = [], archived = false, archiveTs, locked = false, space }) {
    return {
      id,
      type,
      kind: "thread",
      guildId,
      parentId,
      name,
      ownerId,
      flags: 0,
      overwrites: [],
      threadMeta: {
        archived,
        archiveTs: archiveTs ?? createTs,
        autoArchiveDuration: 4320,
        locked,
        createTs,
      },
      appliedTags,
      parentIsForum,
      memberIds: new Set(memberIds),
      joinedAt: createTs,
      messages: [],
      totalSent: 0,
      space,
      deleted: false,
    };
  }

  /** Mark a guild as left / removed (GUILD_DELETE without `unavailable`). */
  removeGuild(guildId) {
    const guild = this.getGuild(guildId);
    if (!guild) throw ERRORS.unknownGuild();
    guild.removed = true;
    return guild;
  }

  /**
   * Create a guild channel, or a DM / group DM when `recipientIds` is given (CHANNEL_CREATE).
   * @param {{guildId?: string, name?: string, type?: number, parentId?: string, topic?: string,
   *   recipientIds?: string[]}} input
   */
  createChannel(input) {
    const ts = Date.now();
    const id = this.live.next(ts);
    if (!input.guildId) {
      const recipientIds = (input.recipientIds || []).map(String).filter((u) => this.users.has(u));
      if (!recipientIds.length) throw ERRORS.unknownUser();
      const isGroup = recipientIds.length > 1 || input.type === CH.GROUP_DM;
      const channel = {
        id,
        type: isGroup ? CH.GROUP_DM : CH.DM,
        kind: isGroup ? "group_dm" : "dm",
        guildId: null,
        name: isGroup ? (input.name ?? null) : null,
        icon: null,
        ownerId: isGroup ? this.ids.me : undefined,
        recipientIds,
        messages: [],
        deleted: false,
      };
      this.channels.set(id, channel);
      return channel;
    }
    const guild = this.getGuild(input.guildId);
    if (!guild) throw ERRORS.unknownGuild();
    const type = Number.isInteger(input.type) ? input.type : CH.TEXT;
    const channel = {
      id,
      type,
      kind: "guild",
      guildId: guild.id,
      name: String(input.name || "channel-baru"),
      position: guild.channelIds.length,
      parentId: input.parentId || null,
      topic: input.topic ?? null,
      overwrites: [],
      flags: 0,
      messages: type === CH.CATEGORY ? undefined : [],
      threadIds: [],
      availableTags: type === CH.FORUM ? [] : undefined,
      deleted: false,
    };
    this.channels.set(id, channel);
    guild.channelIds.push(id);
    this.noteGuildChange(guild.id, { type: "channel", id });
    return channel;
  }

  /** Update a guild channel's name / topic / position / overwrites (CHANNEL_UPDATE). */
  updateChannel(input) {
    const channel = this.getChannel(input.channelId);
    if (!channel || channel.kind === "thread") throw ERRORS.unknownChannel();
    if (input.name !== undefined) channel.name = String(input.name);
    if (input.topic !== undefined) channel.topic = input.topic;
    if (Number.isInteger(input.position)) channel.position = input.position;
    if (Array.isArray(input.overwrites)) {
      channel.overwrites = input.overwrites.map((o) => ({
        id: String(o.id),
        type: Number(o.type) || 0,
        allow: BigInt(o.allow || 0),
        deny: BigInt(o.deny || 0),
      }));
    }
    if (channel.guildId) this.noteGuildChange(channel.guildId, { type: "channel", id: channel.id });
    return channel;
  }

  /** Delete a guild channel or DM (CHANNEL_DELETE). */
  deleteChannel(channelId) {
    const channel = this.getChannel(channelId);
    if (!channel || channel.kind === "thread") throw ERRORS.unknownChannel();
    channel.deleted = true;
    if (channel.guildId) this.noteGuildChange(channel.guildId, { type: "channel_delete", id: channel.id });
    return channel;
  }

  /** Archive / lock / rename / retag a thread (THREAD_UPDATE). */
  updateThread(input) {
    const thread = this.getChannel(input.threadId);
    if (!thread || thread.kind !== "thread") throw ERRORS.unknownChannel();
    if (input.name !== undefined) thread.name = String(input.name);
    if (input.archived !== undefined) {
      thread.threadMeta.archived = Boolean(input.archived);
      thread.threadMeta.archiveTs = Date.now();
    }
    if (input.locked !== undefined) thread.threadMeta.locked = Boolean(input.locked);
    if (Array.isArray(input.appliedTags)) thread.appliedTags = input.appliedTags.map(String);
    return thread;
  }

  /** Delete a thread (THREAD_DELETE). */
  deleteThread(threadId) {
    const thread = this.getChannel(threadId);
    if (!thread || thread.kind !== "thread") throw ERRORS.unknownChannel();
    thread.deleted = true;
    const parent = this.channels.get(thread.parentId);
    if (parent) parent.threadIds = parent.threadIds.filter((id) => id !== thread.id);
    return thread;
  }

  /** Add or change a relationship (RELATIONSHIP_ADD). */
  addRelationship(userId, type = 1) {
    if (!this.users.has(String(userId)) || String(userId) === this.ids.me) throw ERRORS.unknownUser();
    const existing = this.relationships.find((r) => r.userId === String(userId));
    if (existing) {
      existing.type = Number(type);
      return existing;
    }
    const relationship = { userId: String(userId), type: Number(type), since: Date.now() };
    this.relationships.push(relationship);
    return relationship;
  }

  /** Remove a relationship (RELATIONSHIP_REMOVE). */
  removeRelationship(userId) {
    const index = this.relationships.findIndex((r) => r.userId === String(userId));
    if (index < 0) throw ERRORS.unknownUser();
    return this.relationships.splice(index, 1)[0];
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Summary (for tests)

  /**
   * Everything a test needs to know about the world, without the messages themselves.
   * @returns {object}
   */
  summary() {
    const channels = [];
    let messages = 0;
    let accessibleMessages = 0;
    for (const c of this.channels.values()) {
      if (c.deleted) continue;
      if (c.guildId && this.guilds.get(c.guildId)?.removed) continue;
      const accessible = this.canView(c);
      const count = c.messages ? c.messages.length : 0;
      messages += count;
      if (accessible) accessibleMessages += count;
      const entry = {
        id: c.id,
        name: c.name ?? null,
        type: c.type,
        guildId: c.guildId || null,
        parentId: c.parentId || null,
        kind: c.kind,
        accessible,
        messageCount: count,
        threadIds: c.threadIds ? c.threadIds.filter((id) => !this.channels.get(id)?.deleted) : [],
        lastMessageId: c.type === CH.CATEGORY ? null : this.lastMessageId(c),
      };
      if (c.kind === "thread") entry.archived = c.threadMeta.archived;
      if (c.recipientIds) entry.recipientIds = [...c.recipientIds];
      if (c.kind === "dm" || c.kind === "group_dm") {
        entry.lazy = Boolean(c.lazy);
        entry.messageRequest = Boolean(c.messageRequest);
        entry.spam = Boolean(c.spam);
        entry.closed = Boolean(c.closed);
        // what the official client's Direct Messages panel shows (and what an export's DM list must equal)
        entry.dmPanel = !c.closed && !c.messageRequest && !c.spam;
      }
      const voice = VOICE_CHANNEL_TYPES.has(c.type) || VOICE_CHANNEL_TYPES.has(this.channels.get(c.parentId)?.type);
      entry.exported = accessible && !voice && (c.kind === "dm" || c.kind === "group_dm" ? entry.dmPanel : true);
      channels.push(entry);
    }
    const guilds = this.guildList().map((g) => ({
      id: g.id,
      name: g.name,
      large: g.large,
      memberCount: g.memberCount,
      needsSubscription: g.memberCount > LAZY_GUILD_MEMBERS,
      channelIds: g.channelIds.filter((id) => !this.channels.get(id)?.deleted),
      threadIds: channels.filter((c) => c.kind === "thread" && c.guildId === g.id).map((c) => c.id),
    }));
    const byKind = (kind) => channels.filter((c) => c.kind === kind);
    const relCount = (type) => this.relationships.filter((r) => r.type === type).length;
    const threads = byKind("thread");
    const privates = channels.filter((c) => c.kind === "dm" || c.kind === "group_dm");
    const open = privates.filter((c) => !c.closed);
    return {
      seed: this.seed,
      baseTime: this.baseTime,
      buildMs: this.buildMs,
      account: {
        id: this.ids.me,
        username: this.me.username,
        global_name: this.me.global_name,
        email: CREDENTIALS.email,
      },
      credentials: { ...CREDENTIALS },
      guilds,
      channels,
      totals: {
        guilds: guilds.length,
        guildChannels: byKind("guild").length,
        categories: channels.filter((c) => c.type === CH.CATEGORY).length,
        threads: threads.length,
        activeThreads: threads.filter((t) => !t.archived).length,
        archivedThreads: threads.filter((t) => t.archived).length,
        dms: byKind("dm").length,
        groupDms: byKind("group_dm").length,
        // READY + READY_SUPPLEMENTAL list the open private channels (requests and spam included, flagged)
        privateChannels: open.length,
        readyPrivateChannels: open.filter((c) => !c.lazy).length,
        lazyPrivateChannels: open.filter((c) => c.lazy).length,
        dmPanel: open.filter((c) => c.dmPanel).length,
        messageRequests: open.filter((c) => c.messageRequest && !c.spam).length,
        spamRequests: open.filter((c) => c.spam).length,
        closedDms: privates.filter((c) => c.closed).length,
        messages,
        accessibleMessages,
        // the messages a default export holds: every accessible server channel + the DMs of the panel
        exportedMessages: channels.filter((c) => c.exported).reduce((sum, c) => sum + c.messageCount, 0),
        users: this.users.size,
        attachments: this.attachments.size,
        relationships: {
          total: this.relationships.length,
          friends: relCount(1),
          blocked: relCount(2),
          incoming: relCount(3),
          outgoing: relCount(4),
        },
      },
      ids: structuredClone(this.ids),
      variants: structuredClone(this.variants),
      // the ids of the Direct Messages panel right now (the truth an export's DM list is checked against)
      dmPanel: this.dmPanel().map((c) => c.id),
    };
  }
}

/**
 * Build a world (convenience wrapper).
 * @param {{seed?: number, baseTime?: number, origin: string, options?: object}} params
 * @returns {World}
 */
export function createWorld(params) {
  return new World(params);
}
