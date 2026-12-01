// Constants shared by the fake Discord modules (test only).

/** The fake account's login (never a real account). */
export const CREDENTIALS = Object.freeze({ email: "solo@example.test", password: "correct horse battery staple" });

/** Permission bits used by the fake (BigInt). */
export const PERMS = Object.freeze({
  CREATE_INSTANT_INVITE: 1n,
  ADMINISTRATOR: 8n,
  ADD_REACTIONS: 64n,
  VIEW_CHANNEL: 1024n,
  SEND_MESSAGES: 2048n,
  EMBED_LINKS: 16384n,
  ATTACH_FILES: 32768n,
  READ_MESSAGE_HISTORY: 65536n,
  MENTION_EVERYONE: 131072n,
  USE_EXTERNAL_EMOJIS: 262144n,
  CONNECT: 1048576n,
  SPEAK: 2097152n,
  CHANGE_NICKNAME: 67108864n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
});

/**
 * A "lazy" guild: Discord streams its messages only to a session that subscribed to it (op 37); an unsubscribed session
 * gets PASSIVE_UPDATE_V2 instead. Upstream uses the same 75,000-member line (discord-large-server-recovery-service.js).
 * Discord's own `large` flag is something else (> 250 members): a large guild below this line streams normally.
 */
export const LAZY_GUILD_MEMBERS = 75_000;

/** Every permission bit (owner / administrator). */
export const ALL_PERMS = (1n << 50n) - 1n;

/** Channel types (Discord numbering). */
export const CH = Object.freeze({
  TEXT: 0,
  DM: 1,
  VOICE: 2,
  GROUP_DM: 3,
  CATEGORY: 4,
  NEWS: 5,
  NEWS_THREAD: 10,
  PUBLIC_THREAD: 11,
  PRIVATE_THREAD: 12,
  STAGE: 13,
  FORUM: 15,
});

/** Message flags used by the fake. */
export const MSG_FLAGS = Object.freeze({ CROSSPOSTED: 1, HAS_THREAD: 32, HAS_SNAPSHOT: 16384 });

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

/**
 * Default "now" of the seeded world (2026-11-19T00:00:00Z): seeded ids come from the ~400 days before it. Fixed, so a
 * fake restarted later (or reset without a baseTime) is the same Discord account with the same ids. Live ids
 * (control API) always come from the real clock and are always higher than every seeded id.
 */
export const DEFAULT_BASE_TIME = Date.UTC(2026, 10, 19);
