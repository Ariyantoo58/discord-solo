// Fake Discord app shell (browser side, test only). Plain ES2022, no modules, no innerHTML: every string from the
// world is attacker-controlled test data and is only ever set with textContent.
//
// What it does, like the real web client: reads the token from localStorage, GETs /api/v9/users/@me with the
// client headers, opens the gateway (zlib-stream), IDENTIFY / heartbeat / RESUME / op 9 handling, renders the server
// bar (data-list-id="guildsnav") and sends op 37 when a server is opened, loads a channel's messages over REST.
(() => {
  "use strict";

  const ENV = window.GLOBAL_ENV || {};
  const API = "/api/v9";
  const GATEWAY_QUERY = "/?encoding=json&v=9&compress=zlib-stream";

  const readToken = () => {
    try {
      const raw = localStorage.getItem("token");
      if (!raw) return null;
      const value = JSON.parse(raw);
      return typeof value === "string" && value ? value : null;
    } catch {
      return null;
    }
  };

  let token = readToken();
  if (!token) {
    location.replace("/login");
    return;
  }

  const uuid = () =>
    typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const properties = {
    os: "Linux",
    browser: "Chrome",
    device: "",
    system_locale: "en-US",
    has_client_mods: false,
    browser_user_agent: navigator.userAgent,
    browser_version: (navigator.userAgent.match(/Chrome\/([\d.]+)/) || [])[1] || "149.0.0.0",
    os_version: "",
    referrer: "",
    referring_domain: "",
    referrer_current: "",
    referring_domain_current: "",
    release_channel: "stable",
    client_build_number: 470000,
    client_event_source: null,
    client_launch_id: uuid(),
    client_app_state: "focused",
  };
  const superProperties = btoa(JSON.stringify(properties));
  const apiHeaders = () => ({
    Authorization: token,
    "X-Super-Properties": superProperties,
    "X-Discord-Locale": "en-US",
    "X-Discord-Timezone": "Asia/Jakarta",
    "X-Debug-Options": "bugReporterEnabled",
  });

  // ------------------------------------------------------------------------------------------------- DOM helpers
  const $ = (id) => document.getElementById(id);
  const el = (tag, attrs = {}, text) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null) continue;
      if (key === "className") node.className = value;
      else node.setAttribute(key, value);
    }
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const setStatus = (text) => {
    $("gateway-status").textContent = text;
  };
  const mark = (key, value) => {
    document.body.dataset[key] = String(value);
  };

  let loggingOut = false;
  function logout(reason, failedToken) {
    if (loggingOut) return;
    loggingOut = true;
    try {
      if (!failedToken || readToken() === failedToken) localStorage.removeItem("token");
      sessionStorage.setItem("fake_logout_reason", reason);
    } catch {
      // storage unavailable
    }
    location.replace("/login");
  }

  async function api(path, retries = 3) {
    const used = token;
    const res = await fetch(`${API}${path}`, { headers: apiHeaders() });
    if (res.status === 401) {
      logout("rest_401", used);
      return { status: 401, body: null };
    }
    const body = await res.json().catch(() => null);
    if (res.status === 429 && retries > 0) {
      await sleep(Math.max(0.1, Number(body?.retry_after) || 1) * 1000);
      return api(path, retries - 1);
    }
    return { status: res.status, body };
  }

  // ------------------------------------------------------------------------------------------------------ state
  const state = {
    me: null,
    guildOrder: [],
    guilds: new Map(),
    channels: new Map(),
    privateChannels: [],
    users: new Map(),
    route: { guildId: null, channelId: null, messageId: null },
    loadToken: 0,
    olderLoading: false,
    historyStart: false,
  };

  const parseRoute = (pathname) => {
    const m = /^\/channels\/(@me|\d+)(?:\/(\d+))?(?:\/(\d+))?\/?$/.exec(pathname);
    if (!m) return { guildId: null, channelId: null, messageId: null };
    return { guildId: m[1] === "@me" ? null : m[1], channelId: m[2] || null, messageId: m[3] || null };
  };

  const displayName = (user) => (user ? user.global_name || user.username || user.id : "unknown");
  const TEXT_TYPES = new Set([0, 5]);
  const firstTextChannel = (guild) => {
    const channels = guild.channelIds.map((id) => state.channels.get(id)).filter(Boolean);
    const categoryPos = (c) => (c.parent_id ? state.channels.get(c.parent_id)?.position ?? 0 : -1);
    channels.sort((a, b) => categoryPos(a) - categoryPos(b) || a.position - b.position);
    return channels.find((c) => TEXT_TYPES.has(c.type)) || channels.find((c) => c.type !== 4) || null;
  };

  function addGuild(raw) {
    const props = raw.properties || raw;
    const id = String(raw.id || props.id);
    const guild = {
      id,
      name: props.name,
      icon: props.icon,
      large: Boolean(raw.large),
      channelIds: [],
    };
    for (const channel of raw.channels || []) {
      state.channels.set(channel.id, { ...channel, guild_id: id });
      guild.channelIds.push(channel.id);
    }
    for (const thread of raw.threads || []) state.channels.set(thread.id, { ...thread, guild_id: id });
    if (!state.guilds.has(id)) state.guildOrder.push(id);
    state.guilds.set(id, guild);
  }

  // Guild cache (GLOBAL_ENV.GUILD_CACHE, like a client that keeps its guilds between sessions): IDENTIFY sends the
  // cached versions, READY answers those guilds in data_mode "partial" with only what changed.
  const GUILD_CACHE_KEY = "fake_guild_cache";
  const readGuildCache = () => {
    if (!ENV.GUILD_CACHE) return {};
    try {
      const value = JSON.parse(localStorage.getItem(GUILD_CACHE_KEY) || "{}");
      return value && typeof value === "object" ? value : {};
    } catch {
      return {};
    }
  };
  const writeGuildCache = (cache) => {
    if (!ENV.GUILD_CACHE) return;
    try {
      localStorage.setItem(GUILD_CACHE_KEY, JSON.stringify(cache));
    } catch {
      // storage full / unavailable
    }
  };
  const cachedGuildVersions = () => {
    const out = {};
    for (const [id, g] of Object.entries(readGuildCache())) if (Number.isFinite(g?.version)) out[id] = g.version;
    return out;
  };
  /** A partial READY guild + the cached copy = the whole guild again (and the cache moves to the new version). */
  function mergePartialGuild(raw, cache) {
    const cached = cache[raw.id];
    if (!cached) return raw;
    const pu = raw.partial_updates || {};
    const deleted = new Set((pu.deleted_channel_ids || []).map(String));
    const byId = new Map((cached.channels || []).map((c) => [c.id, c]));
    for (const id of deleted) byId.delete(id);
    for (const c of pu.channels || []) byId.set(c.id, c);
    return { ...cached, ...raw, properties: cached.properties, channels: [...byId.values()] };
  }

  function applyReady(d) {
    state.me = d.user;
    state.guildOrder = [];
    state.guilds.clear();
    state.channels.clear();
    state.users.clear();
    for (const user of d.users || []) state.users.set(user.id, user);
    const cache = readGuildCache();
    const nextCache = {};
    for (const raw of d.guilds || []) {
      const guild = raw.data_mode === "partial" ? mergePartialGuild(raw, cache) : raw;
      addGuild(guild);
      nextCache[guild.id] = { id: guild.id, version: raw.version, properties: guild.properties, channels: guild.channels || [], large: guild.large };
    }
    writeGuildCache(nextCache);
    state.privateChannels = (d.private_channels || []).map((c) => ({ ...c }));
    for (const channel of state.privateChannels) state.channels.set(channel.id, channel);
    $("me-name").textContent = displayName(d.user);
    renderGuildNav();
    renderSidebar();
  }

  // ----------------------------------------------------------------------------------------------- rendering
  function renderGuildNav() {
    const nav = $("guildsnav");
    const scrollTop = nav.scrollTop;
    nav.replaceChildren();
    const home = el("div", { "data-list-item-id": "guildsnav___home", role: "treeitem", className: "guild home" });
    home.append(el("a", { href: "/channels/@me", "aria-label": "Direct Messages" }, "DM"));
    nav.append(home, el("div", { className: "separator" }));
    for (const id of state.guildOrder) {
      const guild = state.guilds.get(id);
      const first = firstTextChannel(guild);
      const item = el("div", {
        "data-list-item-id": `guildsnav___${id}`,
        role: "treeitem",
        className: `guild${state.route.guildId === id ? " selected" : ""}`,
      });
      const initials = String(guild.name || "?")
        .split(/\s+/)
        .map((w) => w[0] || "")
        .join("")
        .slice(0, 3);
      const href = `/channels/${id}${first ? `/${first.id}` : ""}`;
      const link = el("a", { href, "aria-label": guild.name }, initials);
      let hue = 0;
      for (const ch of id) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
      link.style.background = `hsl(${hue}, 45%, 40%)`;
      item.append(link);
      nav.append(item);
    }
    nav.scrollTop = scrollTop;
  }

  function renderSidebar() {
    const list = $("sidebar-list");
    list.replaceChildren();
    const { guildId } = state.route;
    $("sidebar-nav").setAttribute("aria-label", guildId ? "Channels" : "Direct Messages");
    if (!guildId) {
      $("sidebar-title").textContent = "Direct Messages";
      list.setAttribute("aria-label", "Direct Messages");
      list.setAttribute("data-list-id", "private-channels-uid_1");
      for (const channel of state.privateChannels) {
        const names = (channel.recipient_ids || []).map((id) => displayName(state.users.get(id)));
        const label = channel.name || names.join(", ") || "Unnamed";
        const li = el("li", { className: state.route.channelId === channel.id ? "selected" : "" });
        li.append(el("a", { href: `/channels/@me/${channel.id}` }, `${channel.type === 3 ? "👥 " : "@ "}${label}`));
        list.append(li);
      }
      return;
    }
    const guild = state.guilds.get(guildId);
    $("sidebar-title").textContent = guild ? guild.name : "Unknown server";
    list.setAttribute("aria-label", "Channels");
    list.setAttribute("data-list-id", "channels");
    if (!guild) return;
    const channels = guild.channelIds.map((id) => state.channels.get(id)).filter(Boolean);
    const roots = channels.filter((c) => !c.parent_id).sort((a, b) => a.position - b.position);
    const icon = (c) => ({ 0: "# ", 2: "🔊 ", 5: "📢 ", 15: "💬 " })[c.type] || "";
    const addChannel = (c, depth) => {
      const li = el("li", { className: `${state.route.channelId === c.id ? "selected" : ""} depth-${depth}` });
      li.append(el("a", { href: `/channels/${guildId}/${c.id}` }, `${icon(c)}${c.name}`));
      list.append(li);
    };
    for (const root of roots) {
      if (root.type === 4) {
        list.append(el("li", { className: "category" }, String(root.name).toUpperCase()));
        channels
          .filter((c) => c.parent_id === root.id)
          .sort((a, b) => a.position - b.position)
          .forEach((c) => addChannel(c, 1));
      } else {
        addChannel(root, 0);
      }
    }
  }

  const SYSTEM_TEXT = {
    1: "added someone to the group",
    2: "removed someone from the group",
    3: "started a call",
    4: "changed the channel name",
    5: "changed the channel icon",
    6: "pinned a message",
    7: "joined the server",
    8: "boosted the server",
    18: "started a thread",
    21: "thread starter message",
  };

  function messageNode(m) {
    const channelId = m.channel_id;
    const li = el("li", {
      id: `chat-messages-${channelId}-${m.id}`,
      "data-list-item-id": `chat-messages___chat-messages-${channelId}-${m.id}`,
      className: "message",
    });
    const head = el("div", { className: "head" });
    head.append(el("span", { className: "author" }, displayName(m.author)));
    head.append(el("time", { datetime: m.timestamp }, new Date(m.timestamp).toLocaleString("en-US")));
    if (m.edited_timestamp) head.append(el("span", { className: "edited" }, "(edited)"));
    li.append(head);
    if (m.type !== 0 && m.type !== 19) {
      li.append(el("div", { className: "system" }, `[${SYSTEM_TEXT[m.type] || `type ${m.type}`}]`));
    }
    if (m.referenced_message !== undefined) {
      const ref = m.referenced_message;
      const text = ref
        ? `↪ ${displayName(ref.author)}: ${String(ref.content).slice(0, 80)}`
        : "↪ Original message was deleted";
      li.append(el("div", { className: "reply" }, text));
    }
    if (m.content) li.append(el("div", { className: "content" }, m.content));
    for (const snapshot of m.message_snapshots || []) {
      li.append(el("div", { className: "forward" }, `Forwarded: ${snapshot.message?.content || ""}`));
    }
    const extras = [];
    for (const a of m.attachments || []) extras.push(`📎 ${a.filename}`);
    for (const e of m.embeds || []) extras.push(`▣ ${e.title || e.url || e.type}`);
    for (const s of m.sticker_items || []) extras.push(`🏷 ${s.name}`);
    if (m.poll) extras.push(`📊 ${m.poll.question?.text || "poll"}`);
    for (const r of m.reactions || []) extras.push(`${r.emoji?.name || "?"} ${r.count}`);
    if (extras.length) li.append(el("div", { className: "extras" }, extras.join("  ·  ")));
    return li;
  }

  function showNotice(text) {
    const log = $("messages");
    log.replaceChildren(el("li", { className: "notice" }, text));
  }

  const CHAT_LIMIT = 50;
  function markHistoryStart(log) {
    state.historyStart = true;
    const intro = el("li");
    intro.append(el("div", {}, "This is the beginning of your direct message history."));
    log.prepend(intro);
  }

  async function loadOlderMessages() {
    const scroller = $("message-scroller");
    const log = $("messages");
    const { channelId } = state.route;
    const first = log.querySelector("li.message");
    if (!channelId || !first || scroller.scrollTop > 8 || state.olderLoading || state.historyStart) return;
    const loadToken = state.loadToken;
    const before = first.id.slice(`chat-messages-${channelId}-`.length);
    state.olderLoading = true;
    try {
      const res = await api(`/channels/${channelId}/messages?before=${before}&limit=${CHAT_LIMIT}`);
      if (loadToken !== state.loadToken || res.status !== 200 || !Array.isArray(res.body)) return;
      const height = scroller.scrollHeight;
      log.prepend(...res.body.slice().reverse().map(messageNode));
      if (res.body.length < CHAT_LIMIT) markHistoryStart(log);
      scroller.scrollTop += scroller.scrollHeight - height;
    } finally {
      if (loadToken === state.loadToken) state.olderLoading = false;
    }
  }
  $("message-scroller").addEventListener("scroll", () => loadOlderMessages().catch(() => {}));

  async function loadChannel() {
    const { channelId, messageId, guildId } = state.route;
    const loadToken = ++state.loadToken;
    state.olderLoading = false;
    state.historyStart = false;
    const log = $("messages");
    const title = $("channel-title");
    const scroller = $("message-scroller");
    if (!channelId) {
      title.textContent = guildId ? "" : "Friends";
      scroller.setAttribute("aria-label", "Messages");
      showNotice(guildId ? "Pick a channel." : "Pick a conversation.");
      return;
    }
    let channel = state.channels.get(channelId);
    if (!channel) {
      const res = await api(`/channels/${channelId}`);
      if (loadToken !== state.loadToken) return;
      if (res.status === 200 && res.body) {
        channel = res.body;
        state.channels.set(channel.id, channel);
      } else if (res.status === 404) {
        // Like the real client: an unknown DM goes to Friends, an unknown guild channel to the guild's first channel.
        const guild = guildId ? state.guilds.get(guildId) : null;
        const first = guild ? firstTextChannel(guild) : null;
        history.replaceState(null, "", first ? `/channels/${guildId}/${first.id}` : "/channels/@me");
        route();
        return;
      } else {
        title.textContent = "";
        showNotice(res.status === 403 ? "You don't have permission to view this channel." : `Error ${res.status}`);
        return;
      }
    }
    const recipients = (channel.recipient_ids || []).map((id) => displayName(state.users.get(id)));
    const label = channel.name || recipients.join(", ");
    title.textContent = label;
    scroller.setAttribute("aria-label", `Messages in ${label}`);
    mark("channelId", channelId);
    if (channel.type === 4) {
      showNotice("This is a category.");
      return;
    }
    if (channel.type === 15) {
      const search = "archived=false&sort_by=last_message_time&sort_order=desc&limit=25&offset=0";
      const res = await api(`/channels/${channelId}/threads/search?${search}`);
      if (loadToken !== state.loadToken) return;
      if (res.status !== 200) {
        showNotice(res.status === 403 ? "You don't have permission to view this channel." : `Error ${res.status}`);
        return;
      }
      log.replaceChildren();
      for (const thread of res.body.threads || []) {
        state.channels.set(thread.id, thread);
        const li = el("li", { className: "post", "data-thread-id": thread.id });
        li.append(el("a", { href: `/channels/${guildId}/${thread.id}` }, `💬 ${thread.name}`));
        log.append(li);
      }
      if (!log.children.length) showNotice("No posts yet.");
      return;
    }
    const query = messageId ? `around=${messageId}&limit=${CHAT_LIMIT}` : `limit=${CHAT_LIMIT}`;
    const res = await api(`/channels/${channelId}/messages?${query}`);
    if (loadToken !== state.loadToken) return;
    if (res.status !== 200 || !Array.isArray(res.body)) {
      if (res.status === 403) showNotice("You don't have permission to view this channel.");
      else if (res.status === 404) showNotice("Channel not found.");
      else showNotice(`Error ${res.status}`);
      return;
    }
    log.replaceChildren(...res.body.slice().reverse().map(messageNode));
    if (!res.body.length) showNotice("No messages yet. Say hi!");
    if (!messageId && res.body.length < CHAT_LIMIT) markHistoryStart(log);
    scroller.scrollTop = scroller.scrollHeight;
  }

  // ------------------------------------------------------------------------------------------------- routing
  // op 37 for the open server. While the gateway is not READY / RESUMED the request waits (latest wins) and is sent
  // as soon as it is; a plain RESUME sends nothing (the session keeps its subscriptions).
  function subscribeGuild(guildId, channelId) {
    if (!guildId) return;
    if (!gateway.ready) {
      gateway.pendingSubscription = { guildId, channelId };
      return;
    }
    gateway.pendingSubscription = null;
    const channels = {};
    if (channelId) channels[channelId] = [[0, 99]];
    gatewaySend({
      op: 37,
      d: {
        subscriptions: {
          [guildId]: { typing: true, threads: true, activities: true, member_updates: false, channels },
        },
      },
    });
  }

  function route({ subscribe = true } = {}) {
    let next = parseRoute(location.pathname);
    if (next.guildId && state.me && !state.guilds.has(next.guildId)) {
      // Not (or no longer) in that guild: the real client falls back to /channels/@me.
      history.replaceState(null, "", "/channels/@me");
      next = parseRoute(location.pathname);
    }
    if (next.guildId && !next.channelId && state.guilds.has(next.guildId)) {
      const first = firstTextChannel(state.guilds.get(next.guildId));
      if (first) {
        history.replaceState(null, "", `/channels/${next.guildId}/${first.id}`);
        next.channelId = first.id;
      }
    }
    state.route = next;
    mark("route", location.pathname);
    renderGuildNav();
    renderSidebar();
    if (subscribe && next.guildId) subscribeGuild(next.guildId, next.channelId);
    loadChannel().catch((error) => showNotice(`Error: ${error?.message || error}`));
  }

  function navigate(href) {
    if (href === location.pathname) {
      // Clicking the server that is already open still (re)subscribes it, like a human click on its icon.
      if (state.route.guildId) subscribeGuild(state.route.guildId, state.route.channelId);
      return;
    }
    history.pushState(null, "", href);
    route();
  }

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target instanceof Element ? event.target.closest('a[href^="/channels/"]') : null;
    if (!anchor) return;
    event.preventDefault();
    navigate(anchor.getAttribute("href"));
  });
  window.addEventListener("popstate", () => route());

  // ------------------------------------------------------------------------------------------------- gateway
  /**
   * zlib-stream decoder: ONE DecompressionStream("deflate") per socket (shared zlib context across messages); the
   * decoded text is split into JSON documents with a string-aware brace counter.
   */
  function createDecoder(onJson) {
    const stream = new DecompressionStream("deflate");
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const textDecoder = new TextDecoder();
    let text = "";
    let pos = 0;
    let start = 0;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closed = false;
    const scan = () => {
      for (; pos < text.length; pos += 1) {
        const c = text.charCodeAt(pos);
        if (inString) {
          if (escaped) escaped = false;
          else if (c === 92) escaped = true;
          else if (c === 34) inString = false;
          continue;
        }
        if (c === 34) inString = true;
        else if (c === 123 || c === 91) depth += 1;
        else if (c === 125 || c === 93) {
          depth -= 1;
          if (depth === 0) {
            const json = text.slice(start, pos + 1);
            start = pos + 1;
            try {
              onJson(JSON.parse(json));
            } catch (error) {
              console.error("[fake-discord] gateway parse error", error);
            }
          }
        }
      }
      if (start > 0) {
        text = text.slice(start);
        pos -= start;
        start = 0;
      }
    };
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text += textDecoder.decode(value, { stream: true });
          scan();
        }
      } catch (error) {
        if (!closed) console.warn("[fake-discord] gateway inflate error", error);
      }
    })();
    return {
      push(bytes) {
        if (!closed) writer.write(bytes).catch(() => {});
      },
      close() {
        closed = true;
        writer.abort().catch(() => {});
      },
    };
  }

  const gateway = {
    ws: null,
    ready: false,
    sessionId: null,
    seq: null,
    resumeUrl: null,
    heartbeatTimer: null,
    acked: true,
    reconnectTimer: null,
    identifyTimer: null,
    wantResume: false,
    connects: 0,
    readies: 0,
    resumes: 0,
    pendingSubscription: null,
  };

  function gatewaySend(payload) {
    const ws = gateway.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(payload));
    return true;
  }

  function stopHeartbeat() {
    clearTimeout(gateway.heartbeatTimer);
    gateway.heartbeatTimer = null;
  }

  function startHeartbeat(ws, interval) {
    stopHeartbeat();
    gateway.acked = true;
    const tick = () => {
      if (gateway.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (!gateway.acked) {
        ws.close(4000, "heartbeat not acknowledged");
        return;
      }
      gateway.acked = false;
      ws.send(JSON.stringify({ op: 1, d: gateway.seq }));
      gateway.heartbeatTimer = setTimeout(tick, interval);
    };
    gateway.heartbeatTimer = setTimeout(tick, Math.floor(interval * Math.random()));
  }

  function identify(ws) {
    token = readToken();
    if (!token) {
      logout("no_token");
      return;
    }
    ws.fakeToken = token;
    gateway.sessionId = null;
    gateway.seq = null;
    ws.send(
      JSON.stringify({
        op: 2,
        d: {
          token,
          capabilities: 30717,
          properties,
          presence: { status: "unknown", since: 0, activities: [], afk: false },
          compress: false,
          client_state: { guild_versions: cachedGuildVersions() },
        },
      })
    );
    setStatus("IDENTIFY sent");
  }

  function resume(ws) {
    token = readToken();
    if (!token) {
      logout("no_token");
      return;
    }
    ws.fakeToken = token;
    ws.send(JSON.stringify({ op: 6, d: { token, session_id: gateway.sessionId, seq: gateway.seq } }));
    setStatus("RESUME sent");
  }

  function onDispatch(t, d) {
    switch (t) {
      case "READY":
        gateway.ready = true;
        gateway.sessionId = d.session_id;
        gateway.resumeUrl = d.resume_gateway_url;
        gateway.readies += 1;
        mark("readies", gateway.readies);
        applyReady(d);
        setStatus(`READY as ${displayName(d.user)}`);
        mark("gateway", "ready");
        route({ subscribe: true });
        break;
      case "READY_SUPPLEMENTAL":
        for (const channel of d.lazy_private_channels || []) {
          if (state.privateChannels.some((entry) => entry.id === channel.id)) continue;
          state.privateChannels.push(channel);
          state.channels.set(channel.id, channel);
        }
        renderSidebar();
        break;
      case "RESUMED":
        gateway.ready = true;
        gateway.resumes += 1;
        mark("resumes", gateway.resumes);
        setStatus("RESUMED");
        mark("gateway", "resumed");
        if (gateway.pendingSubscription) {
          const pending = gateway.pendingSubscription;
          subscribeGuild(pending.guildId, pending.channelId);
        }
        break;
      case "MESSAGE_CREATE":
        if (d.channel_id === state.route.channelId && !$(`chat-messages-${d.channel_id}-${d.id}`)) {
          const log = $("messages");
          if (log.querySelector(".notice")) log.replaceChildren();
          log.append(messageNode(d));
          const scroller = $("message-scroller");
          scroller.scrollTop = scroller.scrollHeight;
        }
        break;
      case "MESSAGE_UPDATE": {
        const node = $(`chat-messages-${d.channel_id}-${d.id}`);
        if (node && d.author) node.replaceWith(messageNode(d));
        break;
      }
      case "MESSAGE_DELETE":
        $(`chat-messages-${d.channel_id}-${d.id}`)?.remove();
        break;
      case "GUILD_CREATE":
        addGuild(d);
        renderGuildNav();
        break;
      case "GUILD_DELETE":
        state.guilds.delete(d.id);
        state.guildOrder = state.guildOrder.filter((id) => id !== d.id);
        if (state.route.guildId === d.id) navigate("/channels/@me");
        else renderGuildNav();
        break;
      case "CHANNEL_CREATE":
      case "CHANNEL_UPDATE":
        if (d.guild_id) {
          state.channels.set(d.id, d);
          const guild = state.guilds.get(d.guild_id);
          if (guild && !guild.channelIds.includes(d.id)) guild.channelIds.push(d.id);
        } else if (!state.privateChannels.some((c) => c.id === d.id)) {
          const recipientIds = (d.recipients || []).map((u) => u.id);
          for (const u of d.recipients || []) state.users.set(u.id, u);
          const channel = { ...d, recipient_ids: d.recipient_ids || recipientIds };
          state.privateChannels.push(channel);
          state.channels.set(d.id, channel);
        }
        renderSidebar();
        break;
      case "CHANNEL_DELETE":
        state.channels.delete(d.id);
        state.privateChannels = state.privateChannels.filter((c) => c.id !== d.id);
        for (const guild of state.guilds.values()) guild.channelIds = guild.channelIds.filter((id) => id !== d.id);
        renderSidebar();
        break;
      case "THREAD_CREATE":
      case "THREAD_UPDATE":
        state.channels.set(d.id, d);
        break;
      case "THREAD_DELETE":
        state.channels.delete(d.id);
        break;
      default:
        break;
    }
  }

  function connect(wantResume) {
    clearTimeout(gateway.reconnectTimer);
    clearTimeout(gateway.identifyTimer);
    stopHeartbeat();
    const resuming = Boolean(wantResume && gateway.sessionId && gateway.resumeUrl);
    const base = String(resuming ? gateway.resumeUrl : ENV.GATEWAY_ENDPOINT).replace(/\/+$/, "");
    const ws = new WebSocket(`${base}${GATEWAY_QUERY}`);
    ws.binaryType = "arraybuffer";
    gateway.ws = ws;
    gateway.ready = false;
    gateway.wantResume = resuming;
    gateway.connects += 1;
    mark("connects", gateway.connects);
    mark("gateway", "connecting");
    setStatus(resuming ? "reconnecting (resume)" : "connecting");
    const decoder = createDecoder((message) => {
      if (gateway.ws === ws) onGatewayMessage(ws, message);
    });
    ws.onmessage = (event) => {
      if (gateway.ws !== ws) return;
      if (typeof event.data === "string") onGatewayMessage(ws, JSON.parse(event.data));
      else decoder.push(new Uint8Array(event.data));
    };
    ws.onclose = (event) => {
      decoder.close();
      if (gateway.ws !== ws) return;
      onGatewayClose(ws, event);
    };
    ws.onerror = () => {};
  }

  function onGatewayMessage(ws, message) {
    if (message.s !== null && message.s !== undefined) {
      gateway.seq = message.s;
      mark("seq", message.s);
    }
    switch (message.op) {
      case 10:
        startHeartbeat(ws, Number(message.d?.heartbeat_interval) || 41250);
        if (gateway.wantResume && gateway.sessionId) resume(ws);
        else identify(ws);
        break;
      case 11:
        gateway.acked = true;
        break;
      case 1:
        ws.send(JSON.stringify({ op: 1, d: gateway.seq }));
        break;
      case 7:
        setStatus("RECONNECT requested");
        ws.close(4000, "reconnect requested");
        break;
      case 9: {
        const resumable = message.d === true;
        if (!resumable) {
          gateway.sessionId = null;
          gateway.seq = null;
        }
        gateway.ready = false;
        setStatus("INVALID_SESSION");
        mark("gateway", "invalid_session");
        gateway.identifyTimer = setTimeout(() => {
          if (gateway.ws === ws && ws.readyState === WebSocket.OPEN) {
            if (resumable && gateway.sessionId) resume(ws);
            else identify(ws);
          } else {
            connect(false);
          }
        }, 1000 + Math.random() * 4000);
        break;
      }
      case 0:
        onDispatch(message.t, message.d);
        break;
      default:
        break;
    }
  }

  function onGatewayClose(ws, event) {
    stopHeartbeat();
    clearTimeout(gateway.identifyTimer);
    gateway.ready = false;
    const info = { code: event.code, reason: event.reason, at: Date.now() };
    try {
      sessionStorage.setItem("fake_last_close", JSON.stringify(info));
    } catch {
      // storage unavailable
    }
    mark("lastClose", event.code);
    mark("gateway", "closed");
    setStatus(`closed (${event.code})`);
    if (event.code === 4004) {
      logout("gateway_4004", ws.fakeToken);
      return;
    }
    if (event.code === 4007 || event.code === 4009) {
      gateway.sessionId = null;
      gateway.seq = null;
    }
    gateway.reconnectTimer = setTimeout(() => connect(true), 1000 + Math.random() * 1000);
  }

  // ---------------------------------------------------------------------------------------------------- boot
  state.route = parseRoute(location.pathname);
  renderGuildNav();
  renderSidebar();
  api("/users/@me")
    .then((res) => {
      if (res.status === 200 && res.body) $("me-name").textContent = displayName(res.body);
    })
    .catch(() => {});
  connect(false);
})();
