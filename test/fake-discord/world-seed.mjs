// The seeded content of the fake Discord world (test only). Deterministic for a given (seed, baseTime): every
// random choice comes from `rng`, every id from a timestamp inside the last ~400 days before `baseTime`.
//
// Named ids land in world.ids, named message variants in world.variants ({channelId, messageId}).

import { CH, DAY, HOUR, MINUTE, MSG_FLAGS, PERMS } from "./constants.mjs";
import { discordTimestamp } from "./snowflake.mjs";

const EVERYONE_PERMS =
  PERMS.CREATE_INSTANT_INVITE |
  PERMS.ADD_REACTIONS |
  PERMS.VIEW_CHANNEL |
  PERMS.SEND_MESSAGES |
  PERMS.EMBED_LINKS |
  PERMS.ATTACH_FILES |
  PERMS.READ_MESSAGE_HISTORY |
  PERMS.USE_EXTERNAL_EMOJIS |
  PERMS.CONNECT |
  PERMS.SPEAK |
  PERMS.CHANGE_NICKNAME |
  PERMS.CREATE_PUBLIC_THREADS |
  PERMS.SEND_MESSAGES_IN_THREADS;

const USERS = [
  ["me", "solo_tester", "Solo Tester"],
  ["userA", "ayu.lestari", "Ayu Lestari"],
  ["userB", "budi_s", "Budi Santoso"],
  ["userBot", "courier_bot", null, { bot: true }],
  ["userXss", "xss_tester", "<img src=x onerror=window.__xss=1>"],
  ["userRtl", "maryam.h", "مريم الحسيني"],
  ["userLong", "bartholomew_the_long_named_one", "Bartholomew Alexander Fitzgerald"],
  ["userCitra", "citra.dewi", "Citra Dewi"],
  ["userDimas", "dimas_p", "Dimas Pratama"],
  ["userEka", "eka.putri", "Eka Putri"],
  ["userFajar", "fajar.n", "Fajar Nugroho"],
  ["userGita", "gita.m", "Gita Maharani"],
  ["userHadi", "hadi.w", "Hadi Wijaya", { noAvatar: true }],
  ["userIndah", "indah_p", "Indah Permata"],
  ["userJoko", "joko.s", "Joko Susilo", { noAvatar: true }],
  ["userKevin", "kevin.w", "Kevin Wong"],
  ["userLina", "lina.m", "Lina Marlina", { animated: true }],
  ["userMei", "mei.chen", "Mei Chen"],
  ["userNina", "nina.r", "Nina Rahma"],
  ["userOscar", "oscar.r", "Oscar Ramos"],
  ["userPutu", "putu.a", "Putu Ardana", { noAvatar: true }],
  ["userRizky", "rizky.a", "Rizky Akbar"],
  ["userSarah", "sarah.k", "Sarah Kim"],
  ["userTomi", "tomi.h", "Tomi Hartono"],
  ["userSpam", "free_nitro_9000", "Free Nitro"],
  ["userWulan", "wulan.s", "Wulan Sari"],
  ["userYoga", "yoga.p", "Yoga Pratama"],
];

const CHATTER = [
  "good morning, everyone",
  "morning!",
  "anyone using Godot 4.3?",
  "the latest build runs on mobile",
  "let’s playtest tonight",
  "ha ha",
  "great",
  "who is handling the UI?",
  "check the dev branch",
  "thanks!",
  "otw",
  "in a quick meeting",
  "the collision bug is still there",
  "pushed to the repo",
  "I will review it tomorrow morning",
  "the art looks great",
  "remember to update the board",
  "any examples of similar games?",
  "lol",
  "noted",
  "ready",
  "the deadline is Friday",
  "frame rate drops in level 3",
  "the shader is heating up the GPU",
  "have you tried restarting the editor?",
  "nice one",
  "good morning from Bali",
  "anyone up for a quick call?",
  "the new sprites look great",
  "merged, thanks",
  "can you share the build?",
  "I'll fix it tonight",
  "pushing a hotfix now",
  "brb",
  "sounds good",
];
const ROLES = [
  "Unity developer",
  "Godot developer",
  "pixel artist",
  "3D modeler",
  "game designer",
  "sound designer",
  "UI/UX artist",
  "Unreal developer",
  "Roblox scripter",
  "level designer",
  "2D animator",
  "QA tester",
];
const GENRES = [
  "2D platformer",
  "roguelike",
  "visual novel",
  "idle clicker",
  "puzzle game",
  "metroidvania",
  "card game",
  "tower defense",
  "farming sim",
  "horror game",
  "racing game",
  "mobile RPG",
];
const ENGINES = ["Unity", "Godot", "Unreal Engine 5", "GameMaker", "Roblox Studio", "Phaser"];
const TASKS = [
  "port our game to mobile",
  "build a multiplayer prototype",
  "make 20 character sprites",
  "fix performance issues",
  "design 10 levels",
  "add Steam achievements",
  "cut a 30 second trailer",
  "rig and animate 5 characters",
];
const LOREM =
  "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et " +
  "dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris. ";

/**
 * Populate `world` (users, guilds, channels, threads, DMs, relationships, messages, attachments).
 * @param {import("./world.mjs").World} world
 * @param {ReturnType<import("./snowflake.mjs").createRng>} rng
 */
export function seedWorld(world, rng) {
  const W = world;
  const base = W.baseTime;
  const ids = W.ids;
  const meta = W.newSpace();
  const mint = (ms, space = meta) => W.mintId(ms, space);
  // Structural ids (users incl. the account, guilds, channels, roles) move with the seed, so another seed is
  // another Discord account (a "wrong account" login) and never shares ids with the first world.
  const seedShift = rng.int(0, 59) * DAY + rng.int(0, DAY - 1);

  // ---------------------------------------------------------------------------------------------------- helpers
  const times = (n, start, end) => {
    const raw = Array.from({ length: n }, () => start + rng.next() * (end - start)).sort((a, b) => a - b);
    let prev = -Infinity;
    return raw.map((t) => {
      let v = Math.floor(t);
      if (v <= prev) v = prev + 1;
      prev = v;
      return v;
    });
  };
  const hash = (text) => {
    let h = 0x811c9dc5;
    for (const ch of text) h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0;
    return h.toString(36);
  };
  /** Discord's media proxy URL for an external image, served by the fake under /external/. */
  const ext = (url) => `${W.origin}/external/${hash(url)}/${url.replace("://", "/")}`;
  const msg = (channel, ts, authorId, content, extra = {}) => {
    const { attachments, id, ...rest } = extra;
    const record = W.newMessageRecord(channel, id || mint(ts, channel.space), ts, authorId, content, rest);
    for (const spec of attachments || []) {
      record.attachmentIds.push(W.addAttachment({ channelId: channel.id, ts, ...spec }));
    }
    W.appendMessage(channel, record);
    return record;
  };
  const variant = (name, record) => {
    W.variants[name] = { channelId: record.channelId, messageId: record.id };
    return record;
  };
  const reaction = (emoji, count, me) => ({
    emoji,
    count,
    count_details: { burst: 0, normal: count },
    burst_colors: [],
    me_burst: false,
    burst_me: false,
    me,
    burst_count: 0,
  });
  const chatter = () => rng.pick(CHATTER);
  const hiringPost = (i) => {
    const role = rng.pick(ROLES);
    const genre = rng.pick(GENRES);
    const engine = rng.pick(ENGINES);
    const lo = rng.int(3, 15) * 100;
    switch (i % 4) {
      case 0: {
        const hi = lo + rng.int(5, 20) * 100;
        return `[HIRING] Looking for a ${role} for a ${genre} in ${engine}. Budget $${lo}-$${hi}. DM me!`;
      }
      case 1: {
        const years = rng.int(1, 9);
        const portfolio = `https://small-studio.example/p/${rng.hex(6)}`;
        return `[FOR HIRE] ${role} available, ${years} years of experience. Portfolio: ${portfolio}`;
      }
      case 2:
        return `[PAID] Need a ${role} to ${rng.pick(TASKS)}. $${lo} fixed, deadline ${rng.int(1, 8)} weeks.`;
      default:
        return `[COLLAB] Passion project: ${genre} in ${engine}, looking for a ${role}. Rev share.`;
    }
  };
  const combining = () => String.fromCharCode(0x300 + rng.int(0, 0x6f));
  const zalgo = (text) =>
    [...text].map((c) => c + Array.from({ length: rng.int(2, 6) }, combining).join("")).join("");

  // ------------------------------------------------------------------------------------------------------ users
  for (const [key, username, globalName, opts = {}] of USERS) {
    const created = base - (key === "me" ? 900 : rng.int(500, 2400)) * DAY - seedShift;
    const id = mint(created);
    let avatar = opts.noAvatar ? null : rng.hex(32);
    if (avatar && opts.animated) avatar = `a_${avatar}`;
    W.users.set(id, { id, username, global_name: globalName, avatar, bot: Boolean(opts.bot) });
    ids[key] = id;
  }
  const members = [
    "userA",
    "userB",
    "userCitra",
    "userDimas",
    "userEka",
    "userFajar",
    "userGita",
    "userHadi",
    "userIndah",
    "userJoko",
    "userKevin",
    "userLina",
    "userMei",
    "userNina",
    "userOscar",
    "userPutu",
    "userRizky",
    "userSarah",
    "userTomi",
  ].map((k) => ids[k]);
  const anyMember = () => rng.pick(members);

  // ----------------------------------------------------------------------------------------------------- guilds
  const makeGuild = (key, { name, large, memberCount, ownerKey, createdDaysAgo, joinedDaysAgo, features = [] }) => {
    const createdAt = base - createdDaysAgo * DAY - seedShift;
    const id = mint(createdAt);
    const guild = {
      id,
      name,
      icon: rng.hex(32),
      ownerId: ids[ownerKey],
      large,
      memberCount,
      features,
      createdAt,
      joinedAt: base - joinedDaysAgo * DAY,
      roles: [{ id, name: "@everyone", permissions: EVERYONE_PERMS, position: 0, color: 0 }],
      emojis: [],
      channelIds: [],
      myRoleIds: [],
      memberRoles: {},
      removed: false,
      version: 1700000000000 + W.guilds.size,
    };
    W.guilds.set(id, guild);
    ids[key] = id;
    return guild;
  };
  const addRole = (guild, key, name, permissions, color) => {
    const id = mint(guild.createdAt + HOUR * (guild.roles.length + 1));
    guild.roles.push({ id, name, permissions, position: guild.roles.length, color, hoist: color !== 0 });
    ids[key] = id;
    return id;
  };
  const makeChannel = (guild, key, { type = CH.TEXT, name, parent = null, topic = null, overwrites = [] }) => {
    const id = mint(guild.createdAt + DAY + guild.channelIds.length * HOUR);
    const siblings = guild.channelIds.map((c) => W.channels.get(c)).filter((c) => c.parentId === (parent?.id ?? null));
    const channel = {
      id,
      type,
      kind: "guild",
      guildId: guild.id,
      name,
      position: siblings.length,
      parentId: parent?.id ?? null,
      topic,
      overwrites,
      flags: 0,
      messages: type === CH.CATEGORY ? undefined : [],
      threadIds: [],
      space: W.newSpace(),
      deleted: false,
    };
    W.channels.set(id, channel);
    guild.channelIds.push(id);
    if (key) ids[key] = id;
    return channel;
  };
  const makeThread = (parent, key, { id, name, type = CH.PUBLIC_THREAD, ownerId, createTs, memberIds = [] }) => {
    const thread = W.newThreadRecord({
      id: id || mint(createTs, parent.space),
      type,
      guildId: parent.guildId,
      parentId: parent.id,
      name,
      ownerId,
      createTs,
      parentIsForum: parent.type === CH.FORUM,
      memberIds: [ownerId, ...memberIds],
      space: W.newSpace(),
    });
    W.channels.set(thread.id, thread);
    parent.threadIds.push(thread.id);
    if (key) ids[key] = thread.id;
    return thread;
  };
  const archive = (thread, archiveTs) => {
    thread.threadMeta.archived = true;
    thread.threadMeta.archiveTs = Math.min(archiveTs, base - HOUR);
  };

  // Small Studio
  const small = makeGuild("guildSmall", {
    name: "Small Studio",
    large: false,
    memberCount: 1200,
    ownerKey: "userCitra",
    createdDaysAgo: 600,
    joinedDaysAgo: 420,
  });
  ids.roleEveryone = small.id;
  addRole(small, "roleAdmin", "Admin", PERMS.ADMINISTRATOR, 15158332);
  const roleMember = addRole(small, "roleMember", "Member", 0n, 0);
  const roleRecruiter = addRole(small, "roleRecruiter", "Recruiter", PERMS.MENTION_EVERYONE, 3447003);
  small.myRoleIds = [roleMember];
  small.memberRoles[ids.userCitra] = [ids.roleAdmin];
  small.memberRoles[ids.userKevin] = [roleRecruiter];
  for (const [key, name, animated] of [
    ["emojiBlobcat", "blobcat", false],
    ["emojiParrot", "partyparrot", true],
    ["emojiThink", "pepe_think", false],
  ]) {
    const id = mint(small.createdAt + 2 * DAY + small.emojis.length * HOUR);
    small.emojis.push({ id, name, animated });
    ids[key] = id;
  }
  ids.stickerWave = mint(base - 1000 * DAY - seedShift);
  const catInfo = makeChannel(small, "catInfo", { type: CH.CATEGORY, name: "Info" });
  const general = makeChannel(small, "chGeneral", {
    name: "general",
    parent: catInfo,
    topic: "General chat for Small Studio",
  });
  const news = makeChannel(small, "chNews", {
    type: CH.NEWS,
    name: "news",
    parent: catInfo,
    topic: "Official announcements",
    overwrites: [{ id: small.id, type: 0, allow: 0n, deny: PERMS.SEND_MESSAGES }],
  });
  const htmlChan = makeChannel(small, "chHtml", { name: "<b>bold</b>-chan", parent: catInfo, topic: "<i>topic</i>" });
  const noAccess = makeChannel(small, "chNoAccess", {
    name: "no-access",
    parent: catInfo,
    topic: "staff only",
    overwrites: [{ id: small.id, type: 0, allow: 0n, deny: PERMS.VIEW_CHANNEL }],
  });
  const catWork = makeChannel(small, "catWork", { type: CH.CATEGORY, name: "Work" });
  const jobs = makeChannel(small, "chJobs", {
    name: "jobs",
    parent: catWork,
    topic: "Post job openings here. Format: [HIRING] / [FOR HIRE]. <b>No spam</b>",
  });
  const long = makeChannel(small, "chLong", { name: "long-history", parent: catWork, topic: "3,000 messages" });
  const forum = makeChannel(small, "forum", {
    type: CH.FORUM,
    name: "job-board",
    parent: catWork,
    topic: "One post per job opening",
  });
  const dev = makeChannel(small, "chDev", { name: "dev", parent: catWork, topic: "Technical discussion" });
  const lounge = makeChannel(small, "chVoice", { type: CH.VOICE, name: "Lounge", parent: catWork });
  const tagNames = [
    ["tagHiring", "Hiring"],
    ["tagForHire", "For Hire"],
    ["tagRemote", "Remote"],
    ["tagPaid", "Paid"],
    ["tagCollab", "Collab"],
  ];
  forum.availableTags = tagNames.map(([key, name], i) => {
    const id = mint(small.createdAt + 3 * DAY + i * MINUTE);
    ids[key] = id;
    return { id, name, moderated: false, emoji_id: null, emoji_name: null };
  });

  // Tiny (+ optional filler guilds so the server bar has to scroll), then the big public server last.
  const tiny = makeGuild("guildTiny", {
    name: "Tiny",
    large: false,
    memberCount: 3,
    ownerKey: "userDimas",
    createdDaysAgo: 200,
    joinedDaysAgo: 150,
  });
  makeChannel(tiny, "chTiny", { name: "chat" });
  ids.extraGuilds = [];
  const extra = Math.max(0, Math.min(200, Number(W.options.extraGuilds) || 0));
  for (let i = 0; i < extra; i += 1) {
    const g = makeGuild(`extraGuild${i + 1}`, {
      name: `Sample Server ${i + 1}`,
      large: false,
      memberCount: 10 + i,
      ownerKey: "userOscar",
      createdDaysAgo: 300,
      joinedDaysAgo: 250,
    });
    ids.extraGuilds.push(g.id);
    const ch = makeChannel(g, null, { name: "general" });
    msg(ch, base - (100 + i) * MINUTE, anyMember(), `hello from Sample Server ${i + 1}`);
  }
  const big = makeGuild("guildLarge", {
    name: "Big Public Server",
    large: true,
    memberCount: 150000,
    ownerKey: "userOscar",
    createdDaysAgo: 1500,
    joinedDaysAgo: 410,
    features: ["COMMUNITY", "NEWS", "DISCOVERABLE", "ANIMATED_ICON"],
  });
  addRole(big, "roleModerator", "Moderator", PERMS.MENTION_EVERYONE, 10181046);
  const catLarge = makeChannel(big, "catLarge", { type: CH.CATEGORY, name: "Community" });
  const bigHiring = makeChannel(big, "chLargeHiring", { name: "hiring", parent: catLarge, topic: "Job posts only" });
  const bigChat = makeChannel(big, "chLargeChat", { name: "chat", parent: catLarge, topic: "General chat" });

  // ------------------------------------------------------------------------------------------- private channels
  const makePrivate = (key, { type = CH.DM, recipientKeys, name = null, firstTs }) => {
    const id = mint(firstTs - DAY - seedShift);
    const channel = {
      id,
      type,
      kind: type === CH.GROUP_DM ? "group_dm" : "dm",
      guildId: null,
      name,
      icon: type === CH.GROUP_DM ? rng.hex(32) : null,
      ownerId: type === CH.GROUP_DM ? ids.me : undefined,
      recipientIds: recipientKeys.map((k) => ids[k]),
      messages: [],
      space: W.newSpace(),
      deleted: false,
    };
    W.channels.set(id, channel);
    ids[key] = id;
    return channel;
  };
  const dmLong = makePrivate("dmLong", { recipientKeys: ["userA"], firstTs: base - 400 * DAY });
  const dmB = makePrivate("dmB", { recipientKeys: ["userB"], firstTs: base - 380 * DAY });
  const dmBot = makePrivate("dmBot", { recipientKeys: ["userBot"], firstTs: base - 90 * DAY });
  const dmXss = makePrivate("dmXss", { recipientKeys: ["userXss"], firstTs: base - 20 * DAY });
  const group = makePrivate("groupDm", {
    type: CH.GROUP_DM,
    recipientKeys: ["userB", "userCitra", "userMei"],
    name: "Project X",
    firstTs: base - 300 * DAY,
  });

  // -------------------------------------------------------------------------------------------- relationships
  const relationship = (key, type) =>
    W.relationships.push({ userId: ids[key], type, since: base - rng.int(10, 700) * DAY });
  for (const key of ["userA", "userB", "userCitra", "userDimas", "userEka"]) relationship(key, 1);
  relationship("userSpam", 2);
  relationship("userWulan", 3);
  relationship("userYoga", 4);

  // ----------------------------------------------------------------------------------------------- embed kits
  const richEmbed = (ts) => ({
    type: "rich",
    title: "Job opening: Game Programmer (Godot)",
    url: "https://small-studio.example/jobs/godot-programmer",
    description: "We need a **Godot programmer** for a 2D project.\n- remote\n- 3 months",
    color: 5814783,
    timestamp: discordTimestamp(ts - HOUR),
    author: {
      name: "Small Studio HR",
      url: "https://small-studio.example/hr",
      icon_url: "https://small-studio.example/hr.png",
      proxy_icon_url: ext("https://small-studio.example/hr.png"),
    },
    thumbnail: {
      url: "https://small-studio.example/thumb.png",
      proxy_url: ext("https://small-studio.example/thumb.png"),
      width: 80,
      height: 80,
      flags: 0,
    },
    image: {
      url: "https://small-studio.example/banner.png",
      proxy_url: ext("https://small-studio.example/banner.png"),
      width: 640,
      height: 320,
      content_type: "image/png",
      flags: 0,
    },
    footer: {
      text: "Posted via Courier Bot",
      icon_url: "https://small-studio.example/bot.png",
      proxy_icon_url: ext("https://small-studio.example/bot.png"),
    },
    fields: [
      { name: "Pay", value: "$1,000 - $2,000", inline: true },
      { name: "Location", value: "Remote", inline: true },
      { name: "Duration", value: "3 months", inline: true },
      { name: "Requirements", value: "Godot 4 experience, knowledge of GDScript, and teamwork.", inline: false },
    ],
    content_scan_version: 2,
  });
  const linkEmbed = () => ({
    type: "link",
    url: "https://godot.example/article/godot-4-3-a-shared-effort/",
    title: "Godot 4.3, a shared effort",
    description: "Godot 4.3 is out, with hundreds of improvements from contributors all over the world.",
    provider: { name: "Godot Engine" },
    thumbnail: {
      url: "https://godot.example/storage/blog/covers/godot-4-3.jpg",
      proxy_url: ext("https://godot.example/storage/blog/covers/godot-4-3.jpg"),
      width: 1200,
      height: 630,
      flags: 0,
    },
    content_scan_version: 2,
  });
  const videoEmbed = () => ({
    type: "video",
    url: "https://video.example/watch?v=dQw4w9WgXcQ",
    title: "Devlog #1: making a game in 48 hours",
    description: "Game jam devlog.",
    color: 16711680,
    author: { name: "Small Studio", url: "https://video.example/@smallstudio" },
    provider: { name: "YouTube", url: "https://video.example" },
    thumbnail: {
      url: "https://img.video.example/vi/dQw4w9WgXcQ/maxresdefault.jpg",
      proxy_url: ext("https://img.video.example/vi/dQw4w9WgXcQ/maxresdefault.jpg"),
      width: 1280,
      height: 720,
      flags: 0,
    },
    video: { url: "https://video.example/embed/dQw4w9WgXcQ", width: 1280, height: 720, flags: 0 },
    content_scan_version: 2,
  });
  const xssEmbed = () => ({
    type: "rich",
    title: "<img src=x onerror=window.__xss=1>",
    url: "javascript:window.__xss=1",
    description: "<script>window.__xss=1</script> [click](javascript:window.__xss=1)",
    color: 15158332,
    author: { name: "<b onmouseover=window.__xss=1>author</b>", url: "javascript:window.__xss=1" },
    fields: [
      { name: "<svg onload=window.__xss=1>", value: "<img src=x onerror=window.__xss=1>", inline: true },
      { name: "link", value: "[x](javascript:window.__xss=1)", inline: false },
    ],
    footer: { text: '<iframe src="javascript:window.__xss=1"></iframe>' },
    content_scan_version: 2,
  });
  const ssrfEmbed = () => ({
    type: "rich",
    title: "Metadata check",
    description: "embedded image at an internal address",
    image: {
      url: "http://169.254.169.254/latest/meta-data/",
      proxy_url: "http://127.0.0.1:18610/api/health",
      width: 100,
      height: 100,
      flags: 0,
    },
    content_scan_version: 2,
  });

  // ---------------------------------------------------------------------------------------- #jobs (55 messages)
  let jobsForwardSource = null;
  times(55, base - 395 * DAY, base - 2 * HOUR).forEach((ts, i) => {
    if (i === 2) {
      jobsForwardSource = variant(
        "forwardSource",
        msg(jobs, ts, ids.userKevin, "[HIRING] Godot programmer, remote, 3 months. Details below.", {
          embeds: [richEmbed(ts)],
          attachments: [{ filename: "brief.pdf", text: "Brief: Godot programmer, 3 months" }],
        })
      );
    } else if (i % 11 < 8) {
      msg(jobs, ts, anyMember(), hiringPost(i));
    } else {
      msg(jobs, ts, anyMember(), chatter());
    }
  });
  ids.jobsForwardSource = jobsForwardSource.id;

  // ------------------------------------------------------------------------------------ #general (300 messages)
  const gid = small.id;
  const G = general;
  let plain = null;
  let pinned = null;
  // say(author, content, extra) -> a factory run at the variant's timestamp; ANY = a random member at that moment.
  const ANY = null;
  const say =
    (author, content, extra = {}) =>
    (ts) =>
      msg(G, ts, author === ANY ? anyMember() : author, content, extra);
  const files = (...specs) => ({ attachments: specs.map((s) => (typeof s === "string" ? { filename: s } : s)) });
  const MARKDOWN =
    "**bold** *italic* _also italic_ __underline__ ~~strike~~ ||spoiler|| `inline code` ***bold italic***";
  const MENTIONS = `<@${ids.userA}> <@!${ids.userB}>, check <#${jobs.id}>, <@&${roleRecruiter}>, please help`;
  const forwardOf = (source) => ({
    flags: MSG_FLAGS.HAS_SNAPSHOT,
    ref: { type: 1, channelId: source.channelId, messageId: source.id, guildId: gid },
    snapshot: {
      type: 0,
      content: source.content,
      embeds: structuredClone(source.embeds),
      attachmentIds: [...source.attachmentIds],
      ts: source.ts,
    },
  });
  const generalVariants = [
    ["plain", (ts) => (plain = say(ids.userCitra, "Hello everyone! Welcome to Small Studio.")(ts))],
    ["join", say(ids.userFajar, "", { type: 7 })],
    ["markdown", say(ANY, MARKDOWN)],
    ["codeBlock", say(ANY, "```js\nconst speed = 4;\nfunction move(p) {\n  p.x += speed;\n}\n```")],
    ["codeBlockNoLang", say(ANY, "```\nplain code block\n  indented\n```")],
    ["quote", say(ANY, "> single-line quote\nplain text")],
    ["multiQuote", say(ANY, ">>> quote across\nseveral lines\nto the end")],
    ["headers", say(ANY, "# Heading One\n## Heading Two\n### Heading Three\nplain text")],
    ["subtext", say(ANY, "-# small subtext")],
    ["lists", say(ANY, "Tasks:\n- level design\n- music\n  - jump sound effect\n1. first\n2. second")],
    ["maskedLink", say(ANY, "Read the [Godot documentation](https://docs.godot.example/en/stable/) first")],
    ["bareLink", say(ANY, "example repository: https://small-studio.example/path/to/repo?tab=readme&ref=main")],
    ["angleLink", say(ANY, "no preview: <https://small-studio.example/no-embed>")],
    ["escapedMarkdown", say(ANY, "this is \\*plain text\\* and \\`not code\\`")],
    ["newlines", say(ANY, "first line\n\nthird line after a blank line\n\n\nsixth line")],
    [
      "mentions",
      say(ids.userCitra, MENTIONS, { mentionIds: [ids.userA, ids.userB], mentionRoleIds: [roleRecruiter] }),
    ],
    ["everyone", say(ids.userCitra, "@everyone meeting at 3 PM", { mentionEveryone: true })],
    ["here", say(ids.userKevin, "@here anyone online?", { mentionEveryone: true })],
    ["customEmoji", say(ANY, `<:blobcat:${ids.emojiBlobcat}> <a:partyparrot:${ids.emojiParrot}> 🎉🔥👍 great`)],
    ["emojiOnly", say(ANY, "🎉")],
    ["timestamp", say(ANY, "Deadline <t:1700000000:R> (exactly <t:1700000000:F>, <t:1700000000:d>)")],
    ["richEmbed", (ts) => say(ids.userBot, "", { embeds: [richEmbed(ts)] })(ts)],
    ["linkEmbed", say(ANY, "https://godot.example/article/godot-4-3-a-shared-effort/", { embeds: [linkEmbed()] })],
    ["videoEmbed", say(ANY, "https://video.example/watch?v=dQw4w9WgXcQ", { embeds: [videoEmbed()] })],
    ["imagePng", say(ANY, "", files({ filename: "screenshot.png", width: 320, height: 180 }))],
    ["imageJpg", say(ANY, "desk photo", files("desk.jpg"))],
    ["imageGif", say(ANY, "", files({ filename: "loading.gif", width: 64, height: 64 }))],
    ["spoilerAttachment", say(ANY, "open after playing", files("SPOILER_ending.png"))],
    ["pdf", say(ANY, "latest proposal", files("proposal.pdf"))],
    ["txt", say(ANY, "", files({ filename: "notes.txt", text: "meeting notes\n- one\n" }))],
    ["zip", say(ANY, "asset pack", files("assets.zip"))],
    [
      "multiAttachment",
      say(ANY, "three files together", files({ filename: "a.png", width: 120, height: 90 }, "b.jpg", "c.pdf")),
    ],
    [
      "tooLarge",
      say(ANY, "final build (large)", files({ filename: "build-final.zip", declaredSize: 80 * 1024 * 1024 })),
    ],
    ["liar", say(ANY, "small file", files({ filename: "small.bin", mode: "liar", declaredSize: 2048 }))],
    ["sticker", say(ANY, "", { stickerItems: [{ id: ids.stickerWave, name: "Wumpus Wave", format_type: 1 }] })],
    [
      "reactions",
      say(ids.userDimas, "Should we use Godot?", {
        reactions: [
          reaction({ id: null, name: "👍" }, 3, true),
          reaction({ id: null, name: "🔥" }, 1, false),
          reaction({ id: ids.emojiBlobcat, name: "blobcat" }, 2, true),
          reaction({ id: ids.emojiParrot, name: "partyparrot", animated: true }, 1, false),
        ],
      }),
    ],
    [
      "pinned",
      (ts) => (pinned = say(ids.userCitra, "📌 Channel rules: be respectful, avoid spam, and use threads.", { pinned: true })(ts)),
    ],
    [
      "pinSystem",
      (ts) =>
        say(ids.userCitra, "", { type: 6, ref: { type: 0, channelId: G.id, messageId: pinned.id, guildId: gid } })(ts),
    ],
    ["edited", (ts) => say(ANY, "this message was edited", { editedTs: ts + 5 * MINUTE })(ts)],
    [
      "reply",
      (ts) =>
        say(ids.userEka, "I agree", {
          type: 19,
          ref: { type: 0, channelId: G.id, messageId: plain.id, guildId: gid },
          mentionIds: [plain.authorId],
        })(ts),
    ],
    [
      "replyDeleted",
      (ts) =>
        say(ids.userGita, "replying to a deleted message", {
          type: 19,
          ref: { type: 0, channelId: G.id, messageId: mint(ts - 10 * MINUTE, G.space), guildId: gid },
        })(ts),
    ],
    ["boost", say(ids.userEka, "", { type: 8 })],
    [
      "poll",
      (ts) =>
        say(ids.userCitra, "", {
          poll: {
            question: { text: "Engine for the next game?" },
            answers: [
              { answer_id: 1, poll_media: { text: "Godot", emoji: { id: null, name: "🤖" } } },
              { answer_id: 2, poll_media: { text: "Unity" } },
              { answer_id: 3, poll_media: { text: "Unreal", emoji: { id: ids.emojiBlobcat, name: "blobcat" } } },
            ],
            expiry: discordTimestamp(ts + DAY),
            allow_multiselect: false,
            layout_type: 1,
            results: {
              is_finalized: true,
              answer_counts: [
                { id: 1, count: 5, me_voted: true },
                { id: 2, count: 2, me_voted: false },
                { id: 3, count: 1, me_voted: false },
              ],
            },
          },
        })(ts),
    ],
    [
      "long4000",
      (ts) => {
        const tail = " [end at 4000]";
        let text = "";
        while (text.length < 4000) text += LOREM;
        return say(ids.userLong, text.slice(0, 4000 - tail.length) + tail)(ts);
      },
    ],
    ["zalgo", (ts) => say(ANY, zalgo("Zalgo is here to stay!"))(ts)],
    ["arabic", say(ids.userRtl, "مرحبا بالجميع! هذا نص عربي لاختبار الاتجاه من اليمين إلى اليسار.")],
    ["hebrew", say(ANY, "שלום לכולם! זה טקסט בעברית לבדיקת כיוון מימין לשמאל.")],
    ["mixedRtl", say(ANY, "Meeting at 10:00 مع الفريق then שלום ok")],
    ["xssScript", say(ids.userXss, "<script>window.__xss=1</script>")],
    ["xssImg", say(ids.userXss, '<img src=x onerror="window.__xss=1">')],
    [
      "xssMaskedLink",
      say(ids.userXss, "[click](javascript:window.__xss=1) and [this](javascript:alert(document.cookie))"),
    ],
    ["xssEmbed", say(ids.userXss, "", { embeds: [xssEmbed()] })],
    ["xssFilename", say(ids.userXss, "", files('"><img src=x onerror=window.__xss=1>.png'))],
    [
      "traversalFilename",
      say(ids.userXss, "", files({ filename: "../../../etc/passwd.txt", text: "root:x:0:0:fake\n" })),
    ],
    ["ssrfEmbed", say(ids.userXss, "", { embeds: [ssrfEmbed()] })],
    [
      "ssrfExternalAttachment",
      say(
        ids.userXss,
        "",
        files({ filename: "x.png", mode: "external", externalUrl: "https://evil.example/x.png", declaredSize: 4096 })
      ),
    ],
    [
      "ssrfRedirect",
      say(ids.userXss, "", files({ filename: "r.png", mode: "redirect", declaredSize: 1234, width: 10, height: 10 })),
    ],
    ["xssAuthor", say(ids.userXss, "hello from a user with a strange name")],
    ["rtlAuthor", say(ids.userRtl, "سلام")],
    ["longNameAuthor", say(ids.userLong, "my name is very long")],
    [
      "botMessage",
      say(ids.userBot, "", {
        embeds: [
          {
            type: "rich",
            title: "Courier Bot",
            description: "Reminder: standup at 10.",
            color: 3447003,
            footer: { text: "Courier Bot v2" },
          },
        ],
      }),
    ],
    ["forward", (ts) => say(ids.userDimas, "", forwardOf(jobsForwardSource))(ts)],
  ];
  const generalTimes = times(300, base - 398 * DAY, base - 30 * MINUTE);
  const slots = new Map(generalVariants.map((v, j) => [Math.floor(((j + 0.5) * 300) / generalVariants.length), v]));
  generalTimes.forEach((ts, i) => {
    const slot = slots.get(i);
    if (slot) variant(slot[0], slot[1](ts));
    else msg(G, ts, anyMember(), chatter());
  });

  // ------------------------------------------------------------------------------------------ smaller channels
  times(3000, base - 399 * DAY, base - 20 * MINUTE).forEach((ts, i) => {
    msg(long, ts, members[i % members.length], `long-history #${String(i + 1).padStart(4, "0")}: ${chatter()}`);
  });
  ids.longFirst = long.messages[0].id;
  ids.longLast = long.messages[long.messages.length - 1].id;

  let newsThreadParent = null;
  times(20, base - 300 * DAY, base - 3 * DAY).forEach((ts, i) => {
    const record = msg(news, ts, ids.userCitra, `📢 Update v0.${i + 1}: ${rng.pick(TASKS)} completed.`, {
      flags: MSG_FLAGS.CROSSPOSTED,
    });
    if (i === 15) newsThreadParent = record;
  });
  const newsThread = makeThread(news, "threadNews", {
    id: newsThreadParent.id,
    type: CH.NEWS_THREAD,
    name: "Discussion for update v0.16",
    ownerId: ids.userCitra,
    createTs: newsThreadParent.ts,
    memberIds: [ids.me],
  });
  newsThreadParent.threadId = newsThread.id;
  newsThreadParent.flags |= MSG_FLAGS.HAS_THREAD;
  msg(newsThread, newsThreadParent.ts + 2000, ids.userCitra, "", {
    type: 21,
    ref: { type: 0, channelId: news.id, messageId: newsThreadParent.id, guildId: gid },
  });
  times(3, newsThreadParent.ts + MINUTE, base - 2 * DAY).forEach((ts) => msg(newsThread, ts, anyMember(), chatter()));

  times(12, base - 350 * DAY, base - 5 * DAY).forEach((ts, i) => {
    msg(noAccess, ts, ids.userCitra, `staff-only message #${i + 1}`);
  });
  times(3, base - 50 * DAY, base - 4 * DAY).forEach((ts, i) => {
    msg(htmlChan, ts, anyMember(), ["testing a strange channel name", "<b>plain text</b>", "ok"][i]);
  });
  times(5, base - 60 * DAY, base - DAY).forEach((ts) => msg(lounge, ts, anyMember(), `(voice chat) ${chatter()}`));

  // ---------------------------------------------------------------------------------------- #dev + its threads
  const devTimes = times(30, base - 390 * DAY, base - 2 * HOUR);
  let devThreadParent = null;
  devTimes.forEach((ts, i) => {
    if (i === 4 || i === 12) {
      const archivedThread = makeThread(dev, i === 4 ? "threadDevArchived" : "threadDevArchived2", {
        name: i === 4 ? "old-ideas" : "release-v1",
        ownerId: ids.userDimas,
        createTs: ts - 1,
        memberIds: i === 12 ? [ids.me] : [],
      });
      const system = msg(dev, ts, ids.userDimas, archivedThread.name, {
        type: 18,
        ref: { type: 0, channelId: archivedThread.id, guildId: gid },
      });
      if (i === 4) variant("threadCreatedSystem", system);
      const n = i === 4 ? 6 : 4;
      const threadTimes = times(n, ts + MINUTE, ts + 5 * DAY);
      threadTimes.forEach((t) => msg(archivedThread, t, rng.pick([ids.userDimas, ids.userEka, ids.me]), chatter()));
      archive(archivedThread, threadTimes[threadTimes.length - 1] + 3 * DAY);
    } else if (i === 8) {
      devThreadParent = variant("threadParent", msg(dev, ts, ids.userEka, "Let’s track the bug in this thread"));
    } else {
      msg(dev, ts, anyMember(), chatter());
    }
  });
  const devThread = makeThread(dev, "threadDev", {
    id: devThreadParent.id,
    name: "bug-tracker",
    ownerId: ids.userEka,
    createTs: devThreadParent.ts,
    memberIds: [ids.me, ids.userDimas],
  });
  devThreadParent.threadId = devThread.id;
  devThreadParent.flags |= MSG_FLAGS.HAS_THREAD;
  variant(
    "threadStarter",
    msg(devThread, devThreadParent.ts + 2000, ids.userEka, "", {
      type: 21,
      ref: { type: 0, channelId: dev.id, messageId: devThreadParent.id, guildId: gid },
    })
  );
  const devThreadEnd = Math.min(devThreadParent.ts + 20 * DAY, base - 30 * MINUTE);
  times(11, devThreadParent.ts + 5 * MINUTE, devThreadEnd).forEach((ts) =>
    msg(devThread, ts, rng.pick([ids.userEka, ids.userDimas, ids.me]), chatter())
  );
  const privateCreate = devTimes[20] + 1;
  const privateThread = makeThread(dev, "threadPrivate", {
    type: CH.PRIVATE_THREAD,
    name: "team-private",
    ownerId: ids.userCitra,
    createTs: privateCreate,
    memberIds: [ids.me],
  });
  times(5, privateCreate + MINUTE, base - HOUR).forEach((ts) =>
    msg(privateThread, ts, rng.pick([ids.userCitra, ids.me]), chatter())
  );

  // ------------------------------------------------------------------------------------- forum #job-board (30)
  const postTimes = times(30, base - 300 * DAY, base - 6 * HOUR);
  const tagIds = forum.availableTags.map((t) => t.id);
  ids.forumPosts = [];
  ids.forumPostsActive = [];
  ids.forumPostsArchived = [];
  postTimes.forEach((createTs, i) => {
    const mine = i === 3 || i === 25;
    const ownerId = mine ? ids.me : anyMember();
    const isPinned = i === 12;
    const title = isPinned
      ? "Job board rules (read first)"
      : `${rng.pick(["Hiring", "For hire", "Paid", "Collab"])}: ${rng.pick(ROLES)} for ${rng.pick(GENRES)}`;
    const replyCount = rng.int(0, 14);
    const repliers = new Set();
    const post = makeThread(forum, null, { name: title, ownerId, createTs, memberIds: [] });
    post.appliedTags = rng.shuffle(tagIds).slice(0, rng.int(1, 2));
    if (isPinned) post.flags = 2;
    msg(post, createTs, ownerId, isPinned ? "One post per job opening. Include the budget and duration." : hiringPost(i), {
      id: post.id,
      attachments: i % 5 === 0 ? [{ filename: "portfolio.png", width: 160, height: 120 }] : [],
    });
    const end = Math.min(createTs + 10 * DAY, base - 10 * MINUTE);
    times(replyCount, createTs + MINUTE, end).forEach((ts) => {
      const author = (i === 20 || i === 22) && repliers.size === 0 ? ids.me : anyMember();
      repliers.add(author);
      msg(post, ts, author, chatter());
    });
    for (const id of repliers) post.memberIds.add(id);
    if (i === 20 || i === 22) post.memberIds.add(ids.me);
    if (i < 10) {
      archive(post, post.messages[post.messages.length - 1].ts + 3 * DAY);
      ids.forumPostsArchived.push(post.id);
    } else {
      ids.forumPostsActive.push(post.id);
    }
    ids.forumPosts.push(post.id);
    if (mine && i === 25) ids.forumPostMine = post.id;
    forum.lastPostId = post.id;
  });

  // ------------------------------------------------------------------------------------------ Big Public Server
  times(60, base - 380 * DAY, base - 3 * HOUR).forEach((ts, i) => msg(bigHiring, ts, rng.pick(members), hiringPost(i)));
  times(500, base - 390 * DAY, base - 15 * MINUTE).forEach((ts, i) =>
    msg(bigChat, ts, i % 100 === 50 ? ids.me : rng.pick(members), chatter())
  );

  // ------------------------------------------------------------------------------------------------------- DMs
  times(1200, base - 399 * DAY, base - 45 * MINUTE).forEach((ts, i) => {
    const author = i % 2 === 0 ? ids.userA : ids.me;
    const extraFields = {};
    if (i % 150 === 75) extraFields.attachments = [{ filename: `photo-${i + 1}.png`, width: 96, height: 72 }];
    if (i % 97 === 13) extraFields.editedTs = ts + 2 * MINUTE;
    if (i % 50 === 25) extraFields.reactions = [reaction({ id: null, name: "😂" }, 1, i % 100 === 25)];
    msg(dmLong, ts, author, `[${String(i + 1).padStart(4, "0")}] ${chatter()}`, extraFields);
  });

  let dmFirst = null;
  const inDmB =
    (author, content, extra = {}) =>
    (ts) =>
      msg(dmB, ts, author, content, extra);
  const call = (ts, participants, minutes) => ({
    type: 3,
    call: { participants, ended_timestamp: discordTimestamp(ts + minutes * MINUTE) },
  });
  const dmBVariants = new Map([
    [3, ["dmPng", inDmB(ids.userB, "here is the bug", files({ filename: "screenshot-bug.png", width: 200, height: 120 }))]],
    [6, ["dmPdf", inDmB(ids.me, "here is the contract", files("contract.pdf"))]],
    [9, ["dmZip", inDmB(ids.userB, "", files("source.zip"))]],
    [11, ["dmTxt", inDmB(ids.userB, "error log", files({ filename: "log.txt", text: "ERROR at line 42\n" }))]],
    [13, ["dmSpoiler", inDmB(ids.userB, "", files("SPOILER_secret.png"))]],
    [15, ["dmGif", inDmB(ids.me, "", files({ filename: "lol.gif", width: 48, height: 48 }))]],
    [17, ["dmMultiAttachment", inDmB(ids.userB, "two images", files("left.png", "right.jpg"))]],
    [
      20,
      [
        "dmReply",
        (ts) =>
          inDmB(ids.me, "okay, I will check", {
            type: 19,
            ref: { type: 0, channelId: dmB.id, messageId: dmFirst.id },
            mentionIds: [ids.userB],
          })(ts),
      ],
    ],
    [
      22,
      [
        "dmReplyDeleted",
        (ts) =>
          inDmB(ids.userB, "that message was deleted", {
            type: 19,
            ref: { type: 0, channelId: dmB.id, messageId: mint(ts - MINUTE, dmB.space) },
          })(ts),
      ],
    ],
    [25, ["dmForward", (ts) => inDmB(ids.me, "", forwardOf(jobsForwardSource))(ts)]],
    [28, ["dmCall", (ts) => inDmB(ids.userB, "", call(ts, [ids.userB, ids.me], 12))(ts)]],
    [31, ["dmEdited", (ts) => inDmB(ids.me, "let’s do tomorrow (edited)", { editedTs: ts + 3 * MINUTE })(ts)]],
    [
      34,
      [
        "dmReactions",
        inDmB(ids.userB, "deal!", {
          reactions: [reaction({ id: null, name: "🤝" }, 2, true), reaction({ id: null, name: "💯" }, 1, false)],
        }),
      ],
    ],
    [37, ["dmPinned", inDmB(ids.userB, "repository address: https://small-studio.example/repo", { pinned: true })]],
  ]);
  times(40, base - 380 * DAY, base - 3 * HOUR).forEach((ts, i) => {
    const entry = dmBVariants.get(i);
    if (entry) variant(entry[0], entry[1](ts));
    else {
      const record = msg(dmB, ts, i % 3 === 0 ? ids.me : ids.userB, chatter());
      if (i === 0) dmFirst = record;
    }
  });

  times(5, base - 90 * DAY, base - 10 * DAY).forEach((ts, i) => {
    if (i === 0) {
      msg(dmBot, ts, ids.userBot, "", {
        embeds: [
          { type: "rich", title: "Welcome!", description: "I’m Courier Bot. Type `help`.", color: 3447003 },
        ],
      });
    } else if (i === 2) {
      variant(
        "botComponents",
        msg(dmBot, ts, ids.userBot, "Confirm your order:", {
          components: [
            {
              type: 1,
              id: 1,
              components: [
                { type: 2, id: 2, style: 1, label: "Confirm", custom_id: "confirm" },
                { type: 2, id: 3, style: 5, label: "Open website", url: "https://small-studio.example" },
              ],
            },
          ],
        })
      );
    } else if (i === 4) {
      msg(dmBot, ts, ids.userBot, "Your order has shipped.");
    } else {
      msg(dmBot, ts, ids.me, i === 1 ? "help" : "ok");
    }
  });

  times(3, base - 20 * DAY, base - 19 * DAY).forEach((ts, i) => {
    msg(dmXss, ts, i === 1 ? ids.me : ids.userXss, ["hi", "who is this?", "<script>window.__xss=1</script>"][i]);
  });

  // Group DM "Project X" (60), with the recipient / name / icon / call system lines.
  const groupSystem = new Map([
    [0, ["groupNameChange", (ts) => msg(group, ts, ids.me, "Project X", { type: 4 })]],
    [1, ["groupRecipientAdd", (ts) => msg(group, ts, ids.me, "", { type: 1, mentionIds: [ids.userJoko] })]],
    [5, ["groupRecipientAddMei", (ts) => msg(group, ts, ids.me, "", { type: 1, mentionIds: [ids.userMei] })]],
    [9, ["groupIconChange", (ts) => msg(group, ts, ids.userCitra, "", { type: 5 })]],
    [20, ["groupCall", (ts) => msg(group, ts, ids.userB, "", call(ts, [ids.userB, ids.userCitra, ids.me], 30))]],
    [30, ["groupRecipientRemove", (ts) => msg(group, ts, ids.me, "", { type: 2, mentionIds: [ids.userJoko] })]],
  ]);
  times(60, base - 300 * DAY, base - 2 * HOUR).forEach((ts, i) => {
    const entry = groupSystem.get(i);
    if (entry) variant(entry[0], entry[1](ts));
    else {
      const pool = [ids.me, ids.userB, ids.userCitra];
      if (i > 1 && i < 30) pool.push(ids.userJoko);
      if (i > 5) pool.push(ids.userMei);
      msg(group, ts, rng.pick(pool), chatter());
    }
  });

  seedFullCoverage({ W, ids, rng, base, mint, msg, times, makeGuild, makeChannel, makePrivate, relationship, chatter, hiringPost, seedShift });
}

/**
 * 0.3.0 (full coverage): the Direct Messages panel cases and two more servers. Seeded LAST, so every earlier id and
 * random draw is exactly what it was before.
 *   dmLazy      an open DM that READY leaves out: it comes in READY_SUPPLEMENTAL lazy_private_channels (in the panel)
 *   dmRequest   a message request (is_message_request): not in the panel ("Message Requests")
 *   dmSpam      a spam request (is_spam + is_message_request): not in the panel ("Spam")
 *   dmClosed    a DM the account closed before Solo ever connected: in no READY, not in the panel
 *   guildMega   "Mega Community", 90,000 members: Discord streams it only to a subscribed session (lazy)
 *   guildMid    "Mid-size Server", 5,000 members, `large` like most community servers, streamed normally (no click)
 */
function seedFullCoverage({ W, ids, rng, base, mint, msg, times, makeGuild, makeChannel, makePrivate, relationship, chatter, hiringPost, seedShift }) {
  for (const [key, username, globalName] of [
    ["userLazyFriend", "lukas.h", "Lukas Hartono"],
    ["userRequester", "carla.studio", "Carla Mendez"],
    ["userScam", "nitro.gift.free", "Free Nitro Gift"],
  ]) {
    const id = mint(base - rng.int(500, 2400) * DAY - seedShift);
    W.users.set(id, { id, username, global_name: globalName, avatar: rng.hex(32), bot: false });
    ids[key] = id;
  }
  relationship("userLazyFriend", 1);

  const dmLazy = makePrivate("dmLazy", { recipientKeys: ["userLazyFriend"], firstTs: base - 200 * DAY });
  dmLazy.lazy = true;
  times(6, base - 199 * DAY, base - 3 * DAY).forEach((ts, i) => {
    msg(dmLazy, ts, i % 2 ? ids.me : ids.userLazyFriend, `[lazy ${i + 1}] ${chatter()}`);
  });

  const dmRequest = makePrivate("dmRequest", { recipientKeys: ["userRequester"], firstTs: base - 5 * DAY });
  dmRequest.messageRequest = true;
  dmRequest.requestTs = base - 5 * DAY + HOUR;
  msg(dmRequest, base - 5 * DAY + HOUR, ids.userRequester, "Hi! Saw your portfolio. Are you open for a paid Unity project?");
  msg(dmRequest, base - 5 * DAY + 2 * HOUR, ids.userRequester, "Budget is around $1500, 6 weeks.");

  const dmSpam = makePrivate("dmSpam", { recipientKeys: ["userScam"], firstTs: base - 4 * DAY });
  dmSpam.messageRequest = true;
  dmSpam.spam = true;
  dmSpam.requestTs = base - 4 * DAY + HOUR;
  msg(dmSpam, base - 4 * DAY + HOUR, ids.userScam, "FREE NITRO for 3 months!!! claim now: https://dlscord-gift.example/claim");

  const dmClosed = makePrivate("dmClosed", { recipientKeys: ["userGita"], firstTs: base - 150 * DAY });
  dmClosed.closed = true;
  times(4, base - 149 * DAY, base - 100 * DAY).forEach((ts, i) => msg(dmClosed, ts, i % 2 ? ids.me : ids.userGita, chatter()));

  const mega = makeGuild("guildMega", {
    name: "Mega Community",
    large: true,
    memberCount: 90_000,
    ownerKey: "userOscar",
    createdDaysAgo: 900,
    joinedDaysAgo: 300,
    features: ["COMMUNITY"],
  });
  const catMega = makeChannel(mega, "catMega", { type: CH.CATEGORY, name: "General" });
  const megaChat = makeChannel(mega, "chMegaChat", { name: "general", parent: catMega, topic: "Casual chat" });
  const megaJobs = makeChannel(mega, "chMegaJobs", { name: "job-openings", parent: catMega, topic: "Job openings" });
  const members = ["userA", "userB", "userCitra", "userDimas", "userEka", "userFajar", "userKevin", "userMei"].map((k) => ids[k]);
  times(40, base - 290 * DAY, base - 40 * MINUTE).forEach((ts) => msg(megaChat, ts, rng.pick(members), chatter()));
  times(10, base - 200 * DAY, base - 5 * HOUR).forEach((ts, i) => msg(megaJobs, ts, rng.pick(members), hiringPost(i)));

  const mid = makeGuild("guildMid", {
    name: "Mid-size Server",
    large: true,
    memberCount: 5000,
    ownerKey: "userDimas",
    createdDaysAgo: 500,
    joinedDaysAgo: 100,
  });
  const midChat = makeChannel(mid, "chMidChat", { name: "chat", topic: "Mid-size server" });
  times(15, base - 90 * DAY, base - 50 * MINUTE).forEach((ts) => msg(midChat, ts, rng.pick(members), chatter()));
}
