/*
 * Discord Solo: offline archive viewer (format "discord-solo-archive/1", see src/export/FORMAT.md).
 * Shipped verbatim as assets/viewer.js inside every export ZIP and opened from disk (file://):
 * plain ES2020, no framework, no build step, no dependencies, no network.
 *
 * SECURITY: every name, message, file name and URL in the archive is attacker-controlled.
 *  - The DOM is built only with createElement / createTextNode / textContent. Nothing in this file uses innerHTML,
 *    outerHTML, insertAdjacentHTML, document.write, eval, Function, string timers or inline event handlers.
 *  - Attributes go through attr() (fixed allow-list). href is set only by linkHttp() (http/https, checked with URL),
 *    linkMedia() (media path regex + an extension browsers open inertly) and linkHash() (our own #/ routes);
 *    src only by mediaEl() (media path regex). Remote URLs are never loaded: they are shown as links.
 *  - Chunk scripts are injected only for manifest ids matching ^[0-9]{1,25}$ and integer page numbers, through the
 *    Trusted Types policy "solo-chunk", which accepts nothing but data/c/<id>/<n>.js (index.html enforces TT).
 *  - Lookups in archive maps use own properties only (an object literal key "__proto__" cannot spoof entries).
 */
(() => {
  'use strict';

  const W = window;
  const D = document;
  const ARCH = (W.SOLO_ARCHIVE = W.SOLO_ARCHIVE || {});

  // ============================================================================================ chunk callback
  // Defined before anything can inject a chunk. A chunk only counts when the viewer asked for exactly that one.
  const pendingPages = new Map(); // "channelId/n" -> { data }
  ARCH.page = function page(channelId, n, messages) {
    const rec = pendingPages.get(String(channelId) + '/' + String(n));
    if (rec && Array.isArray(messages)) rec.data = messages;
  };

  // ============================================================================================ constants
  const FORMAT = 'discord-solo-archive/1';
  const LOCALE = 'en-US';
  const ID_RE = /^[0-9]{1,25}$/;
  const MEDIA_RE = /^media\/[0-9a-f]{2}\/[0-9a-f]{64}\.[a-z0-9]{1,8}$/;
  const CHUNK_RE = /^data\/c\/[0-9]{1,25}\/[1-9][0-9]{0,8}\.js$/;
  const HASH_RE = /^#\/(?:c\/[0-9]{1,25}(?:\/[1-9][0-9]{0,8}(?:\/[0-9]{1,25})?)?|s\/[A-Za-z0-9%._~!*'()-]{0,6000})?$/;
  const MAX_PAGES = 1e8;
  const GROUP_MS = 7 * 60 * 1000;
  const MAX_RESULTS = 500;
  const CACHE_MAX = 8;
  const CHUNK_TIMEOUT_MS = 45000;
  const MD_MAX_LEN = 20000;
  const MD_MAX_DEPTH = 10;
  const MD_BUDGET = 300000;
  const MD_MAX_NODES = 3000; // markdown constructs per message
  const PAGE_MAX_NODES = 150000; // ... and per rendered page
  const PAGE_MEDIA_PRELOAD = 24; // real video/audio players per page (the rest: a play button that builds one)
  const DM_RENDER_LIMIT = 200;
  const THREAD_BATCH = 200; // sidebar thread / forum post rows built per "show more"
  const BIG_ARCHIVE = 400;
  const FILTER_MAX = 300;
  const THEME_KEY = 'discord-solo-viewer:theme';

  // Raster images only. SVG is deliberately NOT an image here: shown inline it is harmless, but the browser's own
  // "Open image in new tab" would open it as a file:// document that runs its script and can read the archive.
  const IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'jfif', 'pjpeg', 'pjp', 'gif', 'webp', 'avif', 'bmp', 'ico', 'apng']);
  const VIDEO_EXT = new Set(['mp4', 'm4v', 'webm', 'ogv', 'mov']);
  const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'oga', 'opus', 'flac', 'm4a', 'aac', 'weba']);
  // Files the viewer links to (opened in a new tab): only standard web types that browsers map to an inert viewer by
  // themselves (image / audio / video / PDF / plain text / JSON / zip / gzip). Every other extension is either active
  // (html, svg, xml, xhtml, mhtml, ...) or gets its type from the OS or from MIME sniffing, which can turn a file into
  // HTML that runs in a file:// tab and reads the archive. Those are never linked: the card shows where the file is.
  const OPEN_EXT = new Set([
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'apng',
    'mp4', 'm4v', 'webm', 'ogv', 'mp3', 'm4a', 'wav', 'ogg', 'oga', 'opus', 'flac',
    'pdf', 'txt', 'json', 'zip', 'gz',
  ]);
  const MAX_INLINE_PIXELS = 40e6; // larger images (decompression bombs) are not decoded inline

  const SKIP_LABEL = { too_large: 'too large', failed: 'failed', disabled: 'disabled', blocked: 'blocked' };
  const STATUS = {
    no_access: {
      short: 'no access',
      title: 'No access',
      icon: 'lock',
      text: 'This account lacked permission to read this channel’s history during the export. The archive contains none of its messages.',
      partial: 'This account lost access to this channel during the export. Its history may be incomplete.',
    },
    error: {
      short: 'failed',
      title: 'Could not retrieve messages',
      icon: 'alert',
      text: 'An error prevented Solo from retrieving messages for this channel.',
      partial: 'An error interrupted the export of this channel. Its history may be incomplete.',
    },
    skipped: {
      short: 'skipped',
      title: 'Skipped',
      icon: 'archive',
      text: 'This channel was outside the selected export scope.',
      partial: 'The export skipped part of this channel. Its history may be incomplete.',
    },
    empty: {
      short: 'empty',
      title: 'Empty',
      icon: 'archive',
      text: 'This channel has no messages in the export date range.',
      partial: '',
    },
  };
  const TYPE_LABEL = {
    0: 'Text channel', 2: 'Voice channel', 5: 'Announcement channel', 13: 'Stage', 15: 'Forum', 16: 'Media channel',
    10: 'Announcement thread', 11: 'Thread', 12: 'Private thread',
  };

  // ============================================================================================ small helpers
  const hasOwn = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
  const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
  const isId = (v) => typeof v === 'string' && ID_RE.test(v);
  const isMedia = (v) => typeof v === 'string' && MEDIA_RE.test(v);
  const arr = (v) => (Array.isArray(v) ? v : []);
  const obj = (v) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null);
  const nat = (v) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1e15 ? v : 0);
  const extOf = (p) => p.slice(p.lastIndexOf('.') + 1);
  const isImagePath = (p) => isMedia(p) && IMG_EXT.has(extOf(p));
  const sticky = (re, s, i) => {
    re.lastIndex = i;
    return re.exec(s);
  };

  // ============================================================================================ DOM builders
  const ATTR_OK = new Set([
    'id', 'alt', 'title', 'target', 'rel', 'datetime', 'width', 'height', 'controls', 'preload', 'loading', 'decoding',
    'playsinline', 'draggable', 'type', 'role', 'tabindex', 'start', 'dir', 'lang', 'disabled', 'placeholder', 'min',
    'max', 'value', 'for', 'name', 'autocomplete', 'spellcheck', 'enterkeyhint', 'inputmode', 'viewBox', 'd',
    'focusable', 'aria-label', 'aria-expanded', 'aria-controls', 'aria-current', 'aria-hidden', 'aria-live',
    'aria-busy', 'aria-atomic', 'aria-describedby', 'data-ch', 'data-id', 'data-kind', 'data-page', 'data-render-ms',
    'data-guild', 'data-theme', 'data-state',
  ]);
  function attr(n, name, value) {
    if (!ATTR_OK.has(name)) throw new Error('viewer: attribute not allowed: ' + name);
    n.setAttribute(name, String(value));
    return n;
  }
  function el(tag, cls, text) {
    const n = D.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null && text !== '') n.textContent = String(text);
    return n;
  }
  function txt(s) {
    return D.createTextNode(s);
  }
  function nameSpan(text, cls) {
    const s = el('span', cls === undefined ? 'sb-name' : cls, text);
    attr(s, 'dir', 'auto');
    return s;
  }
  function badge(text, cls, title) {
    const b = el('span', 'badge ' + (cls || ''), text);
    if (title) attr(b, 'title', title);
    return b;
  }

  // Bidi controls (ALM, LRM, RLM, LRE..RLO, LRI..PDI) can make a link's text read differently from where it goes, so
  // they are removed from every link label.
  const RE_BIDI = new RegExp('[\\u061C\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069]', 'g');
  const stripBidi = (s) => s.replace(RE_BIDI, '');

  function safeHttpUrl(raw) {
    if (typeof raw !== 'string') return null;
    const s = raw.trim();
    if (!s || s.length > 4096) return null;
    let u;
    try {
      u = new URL(s);
    } catch (e) {
      return null;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    // Checked again after normalisation: percent-encoding can make the URL much longer than the raw text.
    return u.href.length <= 4096 ? u.href : null;
  }
  function externalAnchor(href, cls) {
    const a = el('a', cls);
    a.setAttribute('href', href);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer nofollow');
    attr(a, 'dir', 'ltr'); // isolates the link text from bidi overrides written around it
    return a;
  }
  // http(s) link or null. label: string or Node (default: the URL itself). showHost: also show the real destination
  // host (punycode for look-alike letters), so a label cannot pretend to go somewhere else. Always shown for punycode.
  function linkHttp(raw, label, cls, showHost) {
    const href = safeHttpUrl(raw);
    if (!href) return null;
    const a = externalAnchor(href, cls || 'link');
    attr(a, 'title', href);
    if (label && typeof label === 'object' && label.nodeType) a.appendChild(label);
    else a.textContent = stripBidi(label ? String(label) : href);
    let host = '';
    try {
      host = new URL(href).host;
    } catch (e) {
      host = '';
    }
    if (host && (showHost || host.indexOf('xn--') !== -1)) a.appendChild(el('span', 'link-host', ' (' + host + ')'));
    return a;
  }
  // Link to an archived file, only for types a browser opens inertly (see OPEN_EXT).
  function linkMedia(p, cls) {
    if (!isMedia(p) || !OPEN_EXT.has(extOf(p))) return null;
    return externalAnchor(p, cls || 'link');
  }
  // Link to one of our own routes (ids already validated by the caller; checked again here).
  function linkHash(hash, cls) {
    if (!HASH_RE.test(hash)) return el('span', cls);
    const a = el('a', cls);
    a.setAttribute('href', hash);
    return a;
  }
  // <img>/<video>/<audio> with a src from the archive's media folder, or null.
  function mediaEl(tag, p, cls) {
    if (!isMedia(p)) return null;
    const n = el(tag, cls);
    n.setAttribute('src', p);
    return n;
  }

  const SVGNS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    hash: 'M10 3 8 21M16 3l-2 18M4 8h17M3 16h17',
    announce: 'M3 10v4h3l7 4V6l-7 4H3zM16 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12',
    voice: 'M4 9v6h4l5 4V5L8 9H4zM16.5 9a4 4 0 0 1 0 6M19 6.5a8 8 0 0 1 0 11',
    stage: 'M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM6 11a6 6 0 0 0 12 0M12 17v4M8 21h8',
    forum: 'M4 4h12v9H9l-5 4V4zM19 8h1v12l-4-3h-6v-2',
    media: 'M4 5h16v14H4zM4 15l5-5 4 4 3-3 4 4M15 8.5h.01',
    thread: 'M6 3v10a4 4 0 0 0 4 4h9M15 13l4 4-4 4',
    dm: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
    group: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2 21a7 7 0 0 1 14 0M16 4.5a3.5 3.5 0 0 1 0 6.5M22 21a7 7 0 0 0-4-6.3',
    chevron: 'M9 6l6 6-6 6',
    search: 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM20 20l-4.8-4.8',
    filter: 'M4 5h16l-6 7v6l-4 2v-8z',
    moon: 'M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z',
    sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
    menu: 'M4 6h16M4 12h16M4 18h16',
    close: 'M6 6l12 12M18 6 6 18',
    pin: 'M9 3h6l-1 7 3 3H7l3-3-1-7zM12 13v8',
    reply: 'M10 7 5 12l5 5M5 12h9a5 5 0 0 1 5 5v2',
    forward: 'M14 7l5 5-5 5M19 12h-9a5 5 0 0 0-5 5v2',
    file: 'M7 3h7l5 5v13H7zM14 3v5h5',
    lock: 'M6 11h12v9H6zM9 11V8a3 3 0 0 1 6 0v3',
    archive: 'M4 5h16v4H4zM6 9v10h12V9M10 13h4',
    alert: 'M12 3l10 18H2zM12 10v5M12 18h.01',
    link: 'M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1',
    first: 'M18 6l-6 6 6 6M7 6v12',
    prev: 'M15 6l-6 6 6 6',
    next: 'M9 6l6 6-6 6',
    last: 'M6 6l6 6-6 6M17 6v12',
    join: 'M4 12h14M13 6l6 6-6 6',
    boost: 'M12 3l6 9-6 9-6-9z',
    poll: 'M5 20V10M12 20V4M19 20v-7',
    home: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z',
  };
  function icon(name, cls) {
    const s = D.createElementNS(SVGNS, 'svg');
    s.setAttribute('class', cls ? 'icon ' + cls : 'icon');
    attr(s, 'viewBox', '0 0 24 24');
    attr(s, 'aria-hidden', 'true');
    attr(s, 'focusable', 'false');
    const p = D.createElementNS(SVGNS, 'path');
    attr(p, 'd', ICONS[name] || ICONS.hash);
    s.appendChild(p);
    return s;
  }

  // ============================================================================================ formatting
  const FORMATS = {
    full: { dateStyle: 'full', timeStyle: 'medium' },
    short: { dateStyle: 'short', timeStyle: 'short' },
    time: { hour: '2-digit', minute: '2-digit' },
    day: { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' },
    date: { dateStyle: 'medium' },
    t: { hour: '2-digit', minute: '2-digit' },
    T: { hour: '2-digit', minute: '2-digit', second: '2-digit' },
    d: { year: 'numeric', month: '2-digit', day: '2-digit' },
    D: { year: 'numeric', month: 'long', day: 'numeric' },
    f: { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' },
    F: { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' },
  };
  const fmtCache = new Map();
  function fmt(d, kind) {
    let f = fmtCache.get(kind);
    if (!f) {
      try {
        f = new Intl.DateTimeFormat(LOCALE, FORMATS[kind] || FORMATS.short);
      } catch (e) {
        f = null;
      }
      fmtCache.set(kind, f);
    }
    try {
      return f ? f.format(d) : d.toISOString();
    } catch (e) {
      return d.toISOString();
    }
  }
  let rtf = null;
  function relTime(d) {
    try {
      rtf = rtf || new Intl.RelativeTimeFormat(LOCALE, { numeric: 'auto' });
      const diff = (d.getTime() - Date.now()) / 1000;
      const a = Math.abs(diff);
      const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
      for (const [u, s] of units) if (a >= s) return rtf.format(Math.round(diff / s), u);
      return rtf.format(Math.round(diff), 'second');
    } catch (e) {
      return fmt(d, 'f');
    }
  }
  let nf = null;
  function num(n) {
    try {
      nf = nf || new Intl.NumberFormat(LOCALE);
      return nf.format(n);
    } catch (e) {
      return String(n);
    }
  }
  function bytes(n) {
    if (!(typeof n === 'number' && Number.isFinite(n) && n >= 0)) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    let s;
    try {
      s = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: i === 0 ? 0 : 1 }).format(v);
    } catch (e) {
      s = v.toFixed(i === 0 ? 0 : 1);
    }
    return s + ' ' + units[i];
  }
  function toDate(iso) {
    if (typeof iso !== 'string' || iso.length > 40) return null;
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  function timeEl(d, text, cls) {
    const t = el('time', cls, text);
    attr(t, 'datetime', d.toISOString());
    attr(t, 'title', fmt(d, 'full'));
    return t;
  }
  const dayKey = (d) => d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
  const tval = (d) => (d ? d.getTime() : -8.64e15);

  // ============================================================================================ archive index
  const MAN = obj(ARCH.manifest);
  const USERS = obj(ARCH.users) || {};
  const CH = new Map(); // id -> channel info (DMs, guild channels, threads)
  const DMS = [];
  const GUILDS = [];
  const ORDER = []; // display order: DMs, then each guild's channels with their threads
  let ACCOUNT = {};

  function user(id) {
    return isId(id) && hasOwn(USERS, id) ? obj(USERS[id]) : null;
  }
  function userName(id, fallback) {
    const u = user(id);
    return (u && (str(u.n) || str(u.u))) || str(fallback) || 'Unknown';
  }
  function roleName(id) {
    // Optional, backwards-compatible addition (not in format /1): manifest.roles = { "<roleId>": { "n": "name" } }
    const roles = MAN ? obj(MAN.roles) : null;
    const r = roles && hasOwn(roles, id) ? obj(roles[id]) : null;
    return r ? str(r.n) : '';
  }
  function normStatus(s) {
    return s === 'no_access' || s === 'error' || s === 'skipped' || s === 'empty' ? s : 'ok';
  }
  function baseInfo(x, kind) {
    const pages = nat(x.pages);
    return {
      id: x.id,
      kind,
      type: Number.isInteger(x.type) ? x.type : -1,
      name: str(x.name),
      count: nat(x.count),
      pages: pages > MAX_PAGES ? 0 : pages,
      first: toDate(x.first),
      last: toDate(x.last),
      status: normStatus(x.status),
      historyStop: x.historyStop,
      threadDiscovery: obj(x.threadDiscovery),
      topic: str(x.topic),
      nsfw: x.nsfw === true,
      archived: x.archived === true,
      tags: arr(x.tags).map(str).filter(Boolean).slice(0, 20),
      icon: isImagePath(x.icon) ? x.icon : null,
      guild: null,
      cat: null,
      parent: null,
      threads: [],
      recipients: [],
      a: null, // sidebar anchor (once built)
    };
  }
  function indexArchive() {
    ACCOUNT = obj(MAN.account) || {};
    for (const raw of arr(MAN.dms)) {
      const x = obj(raw);
      if (!x || !isId(x.id) || CH.has(x.id)) continue;
      const info = baseInfo(x, x.type === 3 ? 'gdm' : 'dm');
      info.recipients = arr(x.recipients).filter(isId).slice(0, 50);
      if (!info.name) {
        info.name = info.recipients.map((r) => userName(r)).join(', ') || (info.kind === 'gdm' ? 'Unnamed group' : 'Direct messages');
      }
      CH.set(x.id, info);
      DMS.push(info);
    }
    // Newest activity first (stable: ties keep the builder's order).
    DMS.sort((a, b) => tval(b.last) - tval(a.last));
    for (const d of DMS) ORDER.push(d);

    for (const raw of arr(MAN.guilds)) {
      const g = obj(raw);
      if (!g || !isId(g.id)) continue;
      const guild = { id: g.id, name: str(g.name) || 'Unnamed server', icon: isImagePath(g.icon) ? g.icon : null, lost: g.lost === true, cats: [], loose: [], channels: 0 };
      const cats = new Map();
      for (const c of arr(g.categories)) {
        const cx = obj(c);
        if (!cx || !isId(cx.id) || cats.has(cx.id)) continue;
        const cat = { id: cx.id, name: str(cx.name) || 'Category', channels: [], ensure: null };
        cats.set(cx.id, cat);
        guild.cats.push(cat);
      }
      for (const c of arr(g.channels)) {
        const cx = obj(c);
        if (!cx || !isId(cx.id) || CH.has(cx.id)) continue;
        const info = baseInfo(cx, 'channel');
        if (!info.name) info.name = 'channel';
        info.guild = guild;
        info.cat = isId(cx.parentId) && cats.has(cx.parentId) ? cats.get(cx.parentId) : null;
        (info.cat ? info.cat.channels : guild.loose).push(info);
        CH.set(cx.id, info);
        guild.channels++;
        for (const t of arr(cx.threads)) {
          const tx = obj(t);
          if (!tx || !isId(tx.id) || CH.has(tx.id)) continue;
          const ti = baseInfo(tx, 'thread');
          if (!ti.name) ti.name = 'thread';
          if (ti.type < 0) ti.type = 11;
          ti.guild = guild;
          ti.parent = info;
          info.threads.push(ti);
          CH.set(tx.id, ti);
        }
      }
      GUILDS.push(guild);
      const push = (info) => {
        ORDER.push(info);
        for (const t of info.threads) ORDER.push(t);
      };
      guild.loose.forEach(push);
      for (const cat of guild.cats) cat.channels.forEach(push);
    }
  }
  function chIcon(info) {
    if (info.kind === 'dm') return 'dm';
    if (info.kind === 'gdm') return 'group';
    if (info.kind === 'thread') return 'thread';
    switch (info.type) {
      case 5:
        return 'announce';
      case 2:
        return 'voice';
      case 13:
        return 'stage';
      case 15:
        return 'forum';
      case 16:
        return 'media';
      default:
        return 'hash';
    }
  }
  const isForumLike = (info) => info.kind === 'channel' && (info.type === 15 || info.type === 16);
  const hashCh = (id, page, msg) => '#/c/' + id + (page ? '/' + page + (msg ? '/' + msg : '') : '');
  const defaultHash = (info) => (info.pages > 0 && !isForumLike(info) ? hashCh(info.id, info.pages) : hashCh(info.id));
  function chPath(info) {
    if (info.kind === 'dm' || info.kind === 'gdm') return 'Direct Messages';
    const parts = [info.guild ? info.guild.name : ''];
    if (info.kind === 'thread' && info.parent) parts.push(info.parent.name);
    return parts.filter(Boolean).join(' › ');
  }

  // ============================================================================================ chunk loading
  let ttPolicy = null;
  try {
    if (W.trustedTypes && typeof W.trustedTypes.createPolicy === 'function') {
      ttPolicy = W.trustedTypes.createPolicy('solo-chunk', {
        createScriptURL(url) {
          if (typeof url !== 'string' || !CHUNK_RE.test(url)) throw new TypeError('viewer: script url refused');
          return url;
        },
      });
    }
  } catch (e) {
    ttPolicy = null;
  }

  class ChunkError extends Error {
    constructor(kind, path) {
      super(kind);
      this.kind = kind;
      this.path = path;
    }
  }
  const inflight = new Map(); // key -> Promise
  const cache = new Map(); // key -> messages (LRU, CACHE_MAX pages)

  function loadChunk(id, n, store) {
    if (!isId(id) || !Number.isInteger(n) || n < 1 || n > MAX_PAGES) return Promise.reject(new ChunkError('invalid', ''));
    const key = id + '/' + n;
    if (cache.has(key)) {
      const v = cache.get(key);
      cache.delete(key);
      cache.set(key, v);
      return Promise.resolve(v);
    }
    const busy = inflight.get(key);
    if (busy) return busy;
    const path = 'data/c/' + id + '/' + n + '.js';
    let resolveFn;
    let rejectFn;
    const promise = new Promise((res, rej) => {
      resolveFn = res;
      rejectFn = rej;
    });
    inflight.set(key, promise);
    const rec = { data: null };
    pendingPages.set(key, rec);
    const s = D.createElement('script');
    let timer = 0;
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (pendingPages.get(key) === rec) pendingPages.delete(key);
      if (inflight.get(key) === promise) inflight.delete(key);
      s.remove();
      if (err) rejectFn(err);
      else resolveFn(rec.data);
    };
    s.addEventListener('load', () => {
      if (!rec.data) return finish(new ChunkError('corrupt', path));
      if (store !== false) {
        cache.set(key, rec.data);
        while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
      }
      return finish(null);
    });
    s.addEventListener('error', () => finish(new ChunkError('missing', path)));
    timer = setTimeout(() => finish(new ChunkError('timeout', path)), CHUNK_TIMEOUT_MS);
    try {
      s.src = ttPolicy ? ttPolicy.createScriptURL(path) : path;
      D.head.appendChild(s);
    } catch (e) {
      finish(new ChunkError('blocked', path));
    }
    return promise;
  }

  // Message ids are snowflakes (time ordered) and pages are oldest -> newest, so a binary search finds the page in
  // log2(pages) chunk loads. Falls back to a linear scan when the data does not look ordered.
  async function findPage(info, msgId, isStale) {
    let target;
    try {
      target = BigInt(msgId);
    } catch (e) {
      return 0;
    }
    const idOf = (m) => {
      const o = obj(m);
      try {
        return o && isId(o.id) ? BigInt(o.id) : null;
      } catch (e) {
        return null;
      }
    };
    const has = (msgs) => msgs.some((m) => obj(m) && obj(m).id === msgId);
    const seen = new Set();
    let lo = 1;
    let hi = info.pages;
    let ordered = true;
    while (lo <= hi) {
      if (isStale()) return 0;
      const mid = (lo + hi) >> 1;
      let msgs;
      try {
        msgs = await loadChunk(info.id, mid);
      } catch (e) {
        ordered = false; // a page is missing: the search cannot conclude, scan what is there
        break;
      }
      seen.add(mid);
      if (has(msgs)) return mid;
      const first = msgs.length ? idOf(msgs[0]) : null;
      const last = msgs.length ? idOf(msgs[msgs.length - 1]) : null;
      if (first === null || last === null || first > last) {
        ordered = false;
        break;
      }
      if (target < first) hi = mid - 1;
      else if (target > last) lo = mid + 1;
      else return 0; // inside this page's id range but not on it: not in the archive
    }
    // Ordered data and an empty range = not in the archive (e.g. a reply to a message older than a date-range export).
    // Only data that does not look id-ordered is scanned page by page.
    if (ordered) return 0;
    for (let p = 1; p <= info.pages; p++) {
      if (seen.has(p)) continue;
      if (isStale()) return 0;
      try {
        if (has(await loadChunk(info.id, p, false))) return p;
      } catch (e) {
        /* missing chunk: keep looking */
      }
    }
    return 0;
  }

  // ============================================================================================ markdown -> DOM
  const RE_SPECIAL = /[\\*_~|`<@[]|https?:\/\//g;
  const RE_USER = /<@!?([0-9]{1,25})>/y;
  const RE_ROLE = /<@&([0-9]{1,25})>/y;
  const RE_CHAN = /<#([0-9]{1,25})>/y;
  const RE_EMOJI = /<(a?):([A-Za-z0-9_~-]{1,64}):([0-9]{1,25})>/y;
  const RE_TS = /<t:(-?[0-9]{1,14})(?::([tTdDfFR]))?>/y;
  const RE_CMD = /<\/([^\s<>:/]{1,64}(?: [^\s<>:/]{1,64}){0,2}):([0-9]{1,25})>/y;
  const RE_AUTOLINK = /<(https?:\/\/[^\s<>]{1,4000})>/y;
  const RE_EVERY = /@(?:everyone|here)(?![A-Za-z0-9_])/y;
  const RE_URL = /https?:\/\/[^\s<]{0,4000}[^\s<.,:;"')\]]/y;
  const RE_ESCAPABLE = /[!-/:-@[-`{-~]/;
  const RE_WORD = /[A-Za-z0-9_]/;
  const RE_WS = /\s/;
  const RE_CUSTOM_EMOJI_G = /<a?:[A-Za-z0-9_~-]{1,64}:[0-9]{1,25}>/g;
  const RE_QUOTE_LINE = /^ *> /;
  const RE_QUOTE_ALL = /^ *>>> ([\s\S]*)$/;
  const RE_HEADING = /^(#{1,3}) +(\S.*)$/;
  const RE_SUBTEXT = /^-# +(\S.*)$/;
  const RE_LIST_ITEM = /^( *)([-*]|[0-9]{1,9}\.) +(\S.*)$/;
  let RE_EMOJI_ONLY = null;
  let RE_PICTO = null;
  try {
    RE_EMOJI_ONLY = new RegExp('^(?:\\p{Extended_Pictographic}|\\p{Emoji_Modifier}|\\p{Regional_Indicator}|\\u200D|\\uFE0F|\\s)*$', 'u');
    RE_PICTO = new RegExp('\\p{Extended_Pictographic}|\\p{Regional_Indicator}{2}', 'gu');
  } catch (e) {
    /* engine without Unicode property escapes: no jumbo emoji */
  }

  // Work limits per rendered text: ctx.budget bounds the scanning steps, ctx.maxNodes the markdown constructs it may
  // build (per message, and shared by a whole page through pageNodes), so hostile messages cannot build millions of
  // DOM nodes. Past the limit the rest of the text stays plain.
  let pageNodes = Infinity;
  const newCtx = (emj, noLinks) => ({
    emj: obj(emj),
    noLinks: !!noLinks,
    budget: MD_BUDGET,
    nodes: 0,
    maxNodes: Math.min(MD_MAX_NODES, pageNodes),
  });
  const spendNodes = (ctx) => {
    if (pageNodes !== Infinity) pageNodes = Math.max(0, pageNodes - ctx.nodes);
  };

  function renderMarkdown(raw, emj) {
    // U+2028 / U+2029 render differently per browser (Chrome: break, Firefox: nothing): treat them as newlines.
    const text = raw.replace(/[\u2028\u2029]/g, '\n');
    const box = el('div', 'md');
    if (text.length > MD_MAX_LEN) {
      box.classList.add('md-plain');
      box.textContent = text;
    } else {
      if (isJumbo(text)) box.classList.add('md-jumbo');
      const ctx = newCtx(emj, false);
      mdBlocks(text, box, ctx, 0, true);
      spendNodes(ctx);
    }
    // dir=auto only AFTER the children exist: with it set first, Chrome recomputes the direction on every inserted
    // child (quadratic: a message of 20,000 newlines took 4 s; set last it takes ~60 ms).
    attr(box, 'dir', 'auto');
    return box;
  }
  function renderInline(raw, emj, noLinks) {
    const text = raw.replace(/[\u2028\u2029]/g, ' ');
    const frag = D.createDocumentFragment();
    if (text.length > MD_MAX_LEN) frag.appendChild(txt(text));
    else {
      const ctx = newCtx(emj, noLinks);
      mdInline(text, frag, ctx, 0);
      spendNodes(ctx);
    }
    return frag;
  }
  function isJumbo(text) {
    if (text.length > 600) return false;
    const custom = (text.match(RE_CUSTOM_EMOJI_G) || []).length;
    const rest = text.replace(RE_CUSTOM_EMOJI_G, '');
    let uni = 0;
    if (rest.trim()) {
      if (!RE_EMOJI_ONLY || !RE_PICTO || !RE_EMOJI_ONLY.test(rest)) return false;
      uni = (rest.match(RE_PICTO) || []).length;
    }
    const total = custom + uni;
    return total > 0 && total <= 27;
  }
  // Newlines stay inside the text node: .md is white-space: pre-wrap, so no <br> element per line (a hostile page of
  // 500 messages x 4,000 newlines would otherwise build 2 million nodes).
  function textOut(parent, s) {
    if (s) parent.appendChild(txt(s));
  }

  // Block level: fenced code first, then line constructs (quotes, headers, subtext, lists) and paragraphs.
  function mdBlocks(text, parent, ctx, depth, allowQuote) {
    if (depth > MD_MAX_DEPTH) {
      textOut(parent, text);
      return;
    }
    let seg = 0;
    let from = 0;
    for (;;) {
      const open = text.indexOf('```', from);
      if (open === -1) break;
      const close = text.indexOf('```', open + 3);
      if (close === -1) break;
      let body = text.slice(open + 3, close);
      if (!/[^\n]/.test(body)) {
        from = close + 3;
        continue;
      }
      if (ctx.nodes >= ctx.maxNodes) break;
      ctx.nodes++;
      if (open > seg) mdLines(text.slice(seg, open).replace(/\n$/, ''), parent, ctx, depth, allowQuote);
      const lang = /^([A-Za-z0-9_+\-.#]{1,32})\n/.exec(body);
      if (lang && /[^\n]/.test(body.slice(lang[0].length))) body = body.slice(lang[0].length);
      body = body.replace(/^\n+/, '').replace(/\n+$/, '');
      const pre = el('pre', 'md-pre');
      attr(pre, 'dir', 'ltr');
      pre.appendChild(el('code', '', body));
      parent.appendChild(pre);
      seg = from = close + 3 + (text.charCodeAt(close + 3) === 10 ? 1 : 0);
    }
    if (seg < text.length) mdLines(text.slice(seg), parent, ctx, depth, allowQuote);
  }
  function mdLines(seg, parent, ctx, depth, allowQuote) {
    if (!seg) return;
    const lines = seg.split('\n');
    let para = [];
    const flush = () => {
      if (para.length) mdInline(para.join('\n'), parent, ctx, depth);
      para = [];
    };
    let k = 0;
    while (k < lines.length) {
      const line = lines[k];
      let m;
      if (ctx.nodes >= ctx.maxNodes) {
        para.push(line);
        k++;
        continue;
      }
      if (allowQuote && (m = RE_QUOTE_ALL.exec(line))) {
        flush();
        ctx.nodes++;
        const bq = el('blockquote', 'md-quote');
        mdBlocks([m[1]].concat(lines.slice(k + 1)).join('\n'), bq, ctx, depth + 1, false);
        parent.appendChild(bq);
        return;
      }
      if (allowQuote && RE_QUOTE_LINE.test(line)) {
        flush();
        const q = [];
        while (k < lines.length && RE_QUOTE_LINE.test(lines[k])) {
          q.push(lines[k].replace(RE_QUOTE_LINE, ''));
          k++;
        }
        ctx.nodes++;
        const bq = el('blockquote', 'md-quote');
        mdBlocks(q.join('\n'), bq, ctx, depth + 1, false);
        parent.appendChild(bq);
        continue;
      }
      if ((m = RE_HEADING.exec(line))) {
        flush();
        ctx.nodes++;
        const hx = el('h' + m[1].length, 'md-h');
        mdInline(m[2], hx, ctx, depth + 1);
        parent.appendChild(hx);
        k++;
        continue;
      }
      if ((m = RE_SUBTEXT.exec(line))) {
        flush();
        ctx.nodes++;
        const sub = el('div', 'md-sub');
        mdInline(m[1], sub, ctx, depth + 1);
        parent.appendChild(sub);
        k++;
        continue;
      }
      if (RE_LIST_ITEM.test(line)) {
        flush();
        const items = [];
        while (k < lines.length && (m = RE_LIST_ITEM.exec(lines[k]))) {
          items.push({ indent: m[1].length, ordered: m[2] !== '-' && m[2] !== '*', start: parseInt(m[2], 10), text: m[3] });
          k++;
        }
        parent.appendChild(mdList(items, ctx, depth));
        continue;
      }
      para.push(line);
      k++;
    }
    flush();
  }
  // Consecutive list lines -> nested <ul>/<ol> (2+ extra spaces = one level deeper, max 4 levels). A switch between
  // bullets and numbers at the same level starts a new list there.
  function mdList(items, ctx, depth) {
    const frag = D.createDocumentFragment();
    const make = (it) => {
      const l = el(it.ordered ? 'ol' : 'ul', 'md-list');
      if (it.ordered && it.start > 1 && it.start < 1e9) attr(l, 'start', it.start);
      return { list: l, indent: it.indent, ordered: it.ordered };
    };
    let stack = [];
    for (const it of items) {
      let top = stack[stack.length - 1];
      if (!top) {
        top = make(it);
        frag.appendChild(top.list);
        stack = [top];
      } else if (it.indent > top.indent + 1 && stack.length < 4 && top.list.lastElementChild) {
        const sub = make(it);
        top.list.lastElementChild.appendChild(sub.list);
        stack.push(sub);
        top = sub;
      } else {
        while (stack.length > 1 && it.indent < top.indent) {
          stack.pop();
          top = stack[stack.length - 1];
        }
        if (top.ordered !== it.ordered) {
          const next = make(it);
          if (stack.length === 1) frag.appendChild(next.list);
          else stack[stack.length - 2].list.lastElementChild.appendChild(next.list);
          stack[stack.length - 1] = next;
          top = next;
        }
      }
      ctx.nodes++;
      const li = el('li');
      mdInline(it.text, li, ctx, depth + 1);
      top.list.appendChild(li);
    }
    return frag;
  }

  // Inline level: a scanner that stops at characters that can start a construct; each rule either consumes a
  // construct (returns a node) or declines (the character stays text). Work is bounded by ctx.budget.
  function mdInline(text, parent, ctx, depth) {
    if (depth > MD_MAX_DEPTH || ctx.budget <= 0) {
      textOut(parent, text);
      return;
    }
    const re = new RegExp(RE_SPECIAL.source, 'g');
    let pos = 0;
    let last = 0;
    while (pos < text.length) {
      re.lastIndex = pos;
      const m = re.exec(text);
      if (!m) break;
      const i = m.index;
      const r = --ctx.budget > 0 && ctx.nodes < ctx.maxNodes ? mdRule(text, i, ctx, depth) : null;
      if (r) {
        if (i > last) textOut(parent, text.slice(last, i));
        if (r.node) parent.appendChild(r.node);
        ctx.nodes++;
        pos = last = r.end;
      } else {
        pos = i + 1;
      }
    }
    if (last < text.length) textOut(parent, text.slice(last));
  }
  function mdRule(s, i, ctx, depth) {
    switch (s.charCodeAt(i)) {
      case 92: // backslash
        return ruleEscape(s, i);
      case 96: // `
        return ruleCode(s, i);
      case 42: // *
        return (s.charCodeAt(i + 1) === 42 && ruleDouble(s, i, '**', 'strong', ctx, depth)) || ruleStarEm(s, i, ctx, depth);
      case 95: // _
        return (s.charCodeAt(i + 1) === 95 && ruleDouble(s, i, '__', 'u', ctx, depth)) || ruleUnderEm(s, i, ctx, depth);
      case 126: // ~
        return s.charCodeAt(i + 1) === 126 ? ruleStrike(s, i, ctx, depth) : null;
      case 124: // |
        return s.charCodeAt(i + 1) === 124 ? ruleSpoiler(s, i, ctx, depth) : null;
      case 60: // <
        return ruleAngle(s, i, ctx);
      case 64: // @
        return ruleEveryone(s, i);
      case 91: // [
        return ctx.noLinks ? null : ruleMaskedLink(s, i, ctx, depth);
      case 104: // h(ttp)
        return ctx.noLinks ? null : ruleUrl(s, i);
      default:
        return null;
    }
  }
  function isEscaped(s, j) {
    let n = 0;
    for (let k = j - 1; k >= 0 && s.charCodeAt(k) === 92; k--) n++;
    return n % 2 === 1;
  }
  function findDelim(s, from, delim, ctx) {
    let j = from;
    while (j < s.length) {
      j = s.indexOf(delim, j);
      if (j < 0 || --ctx.budget <= 0) return -1;
      if (!isEscaped(s, j)) return j;
      j++;
    }
    return -1;
  }
  function ruleEscape(s, i) {
    const n = s.charAt(i + 1);
    return n && RE_ESCAPABLE.test(n) ? { node: txt(n), end: i + 2 } : null;
  }
  function ruleCode(s, i) {
    let r = 1;
    while (s.charCodeAt(i + r) === 96) r++;
    const fence = '`'.repeat(r);
    let j = i + r;
    for (;;) {
      j = s.indexOf(fence, j);
      if (j < 0) return { node: txt(fence), end: i + r };
      if (s.charCodeAt(j + r) === 96) {
        j += r;
        while (s.charCodeAt(j) === 96) j++;
        continue;
      }
      break;
    }
    let content = s.slice(i + r, j);
    if (!content) return { node: txt(fence + fence), end: j + r };
    if (content.length > 2 && content.charCodeAt(0) === 32 && content.charCodeAt(content.length - 1) === 32 && content.trim()) {
      content = content.slice(1, -1);
    }
    return { node: el('code', 'md-code', content), end: j + r };
  }
  function ruleDouble(s, i, delim, tag, ctx, depth) {
    const c = delim.charCodeAt(0);
    let j = i + 3;
    for (;;) {
      j = findDelim(s, j, delim, ctx);
      if (j < 0) return null;
      if (s.charCodeAt(j + 2) === c) {
        j++;
        continue;
      }
      break;
    }
    const node = el(tag);
    mdInline(s.slice(i + 2, j), node, ctx, depth + 1);
    return { node, end: j + 2 };
  }
  function ruleStarEm(s, i, ctx, depth) {
    const start = i + 1;
    if (start >= s.length || RE_WS.test(s.charAt(start))) return null;
    let j = start;
    while (j < s.length) {
      if (--ctx.budget <= 0) return null;
      const ch = s.charCodeAt(j);
      if (ch === 92) {
        j += 2;
        continue;
      }
      if (ch === 42) {
        if (s.charCodeAt(j + 1) === 42) {
          j += 2;
          continue;
        }
        if (j > start && !RE_WS.test(s.charAt(j - 1))) {
          const node = el('em');
          mdInline(s.slice(start, j), node, ctx, depth + 1);
          return { node, end: j + 1 };
        }
        return null;
      }
      j++;
    }
    return null;
  }
  function ruleUnderEm(s, i, ctx, depth) {
    if (i > 0 && RE_WORD.test(s.charAt(i - 1))) return null;
    const start = i + 1;
    if (start >= s.length) return null;
    let j = start;
    while (j < s.length) {
      if (--ctx.budget <= 0) return null;
      const ch = s.charCodeAt(j);
      if (ch === 92) {
        j += 2;
        continue;
      }
      if (ch === 95) {
        if (s.charCodeAt(j + 1) === 95) {
          j += 2;
          continue;
        }
        if (j > start && (j + 1 >= s.length || !RE_WORD.test(s.charAt(j + 1)))) {
          const node = el('em');
          mdInline(s.slice(start, j), node, ctx, depth + 1);
          return { node, end: j + 1 };
        }
        return null;
      }
      j++;
    }
    return null;
  }
  function ruleStrike(s, i, ctx, depth) {
    const start = i + 2;
    if (start >= s.length || RE_WS.test(s.charAt(start))) return null;
    let j = start + 1;
    for (;;) {
      j = findDelim(s, j, '~~', ctx);
      if (j < 0) return null;
      if (RE_WS.test(s.charAt(j - 1))) {
        j++;
        continue;
      }
      break;
    }
    const node = el('s');
    mdInline(s.slice(start, j), node, ctx, depth + 1);
    return { node, end: j + 2 };
  }
  function ruleSpoiler(s, i, ctx, depth) {
    const j = findDelim(s, i + 3, '||', ctx);
    if (j < 0) return null;
    const node = el('span', 'spoiler');
    attr(node, 'role', 'button');
    attr(node, 'tabindex', '0');
    attr(node, 'aria-expanded', 'false');
    attr(node, 'aria-label', 'Reveal spoiler');
    const inner = el('span', 'spoiler-text');
    inner.inert = true;
    mdInline(s.slice(i + 2, j), inner, ctx, depth + 1);
    node.appendChild(inner);
    return { node, end: j + 2 };
  }
  function ruleAngle(s, i, ctx) {
    let m;
    if ((m = sticky(RE_USER, s, i))) return { node: userMention(m[1]), end: i + m[0].length };
    if ((m = sticky(RE_ROLE, s, i))) return { node: roleMention(m[1]), end: i + m[0].length };
    if ((m = sticky(RE_CHAN, s, i))) return { node: channelMention(m[1], ctx), end: i + m[0].length };
    if ((m = sticky(RE_EMOJI, s, i))) return { node: customEmoji(m[2], m[3], ctx), end: i + m[0].length };
    if ((m = sticky(RE_TS, s, i))) {
      const node = timestampMention(m[1], m[2]);
      return node ? { node, end: i + m[0].length } : null;
    }
    if ((m = sticky(RE_CMD, s, i))) {
      const node = el('span', 'mention', '/' + m[1]);
      attr(node, 'title', 'App command');
      return { node, end: i + m[0].length };
    }
    if (!ctx.noLinks && (m = sticky(RE_AUTOLINK, s, i))) {
      const a = linkHttp(m[1], m[1], 'link');
      return a ? { node: a, end: i + m[0].length } : null;
    }
    return null;
  }
  function ruleEveryone(s, i) {
    const m = sticky(RE_EVERY, s, i);
    return m ? { node: el('span', 'mention', m[0]), end: i + m[0].length } : null;
  }
  function ruleMaskedLink(s, i, ctx, depth) {
    let j = i + 1;
    let nest = 0;
    for (; j < s.length; j++) {
      if (--ctx.budget <= 0) return null;
      const ch = s.charCodeAt(j);
      if (ch === 92) {
        j++;
        continue;
      }
      if (ch === 91) nest++;
      else if (ch === 93) {
        if (nest === 0) break;
        nest--;
      }
    }
    if (j >= s.length || s.charCodeAt(j + 1) !== 40) return null;
    const label = s.slice(i + 1, j);
    if (!label.trim()) return null;
    let k = j + 2;
    let par = 0;
    for (; k < s.length; k++) {
      if (--ctx.budget <= 0) return null;
      const ch = s.charCodeAt(k);
      if (ch === 10) return null;
      if (ch === 92) {
        k++;
        continue;
      }
      if (ch === 40) par++;
      else if (ch === 41) {
        if (par === 0) break;
        par--;
      }
    }
    if (k >= s.length) return null;
    const end = k + 1;
    let target = s.slice(j + 2, k).trim();
    const titled = /^(\S+)\s+(["'])[\s\S]*\2$/.exec(target);
    if (titled) target = titled[1];
    if (target.length > 1 && target.charCodeAt(0) === 60 && target.charCodeAt(target.length - 1) === 62) target = target.slice(1, -1).trim();
    const href = safeHttpUrl(target);
    // Not http(s) (javascript:, data:, file:, ...): the whole construct stays plain text.
    if (!href) return { node: txt(s.slice(i, end)), end };
    const lab = D.createDocumentFragment();
    const prev = ctx.noLinks;
    ctx.noLinks = true;
    mdInline(stripBidi(label), lab, ctx, depth + 1);
    ctx.noLinks = prev;
    // A masked link always shows its real host next to the label (the label is free text and may imitate a URL).
    const a = linkHttp(href, lab, 'link', true);
    return { node: a || txt(s.slice(i, end)), end };
  }
  function ruleUrl(s, i) {
    const m = sticky(RE_URL, s, i);
    if (!m) return null;
    let url = m[0];
    if (s.charCodeAt(i + url.length) === 41 && url.split('(').length > url.split(')').length) url += ')';
    const a = linkHttp(url, url, 'link');
    return a ? { node: a, end: i + url.length } : null;
  }
  // Mention pills carry dir="auto" (set after their text): the name is isolated, so a bidi override inside a user or
  // channel name cannot flip the text around it.
  function userMention(id) {
    const u = user(id);
    const n = u ? str(u.n) || str(u.u) : '';
    const sp = el('span', 'mention', '@' + (n || 'unknown-user'));
    attr(sp, 'title', u && str(u.u) ? '@' + str(u.u) : 'User ' + id);
    attr(sp, 'dir', 'auto');
    return sp;
  }
  function roleMention(id) {
    const n = roleName(id);
    const sp = el('span', 'mention', '@' + (n || 'unknown-role'));
    attr(sp, 'title', 'Role ' + id);
    attr(sp, 'dir', 'auto');
    return sp;
  }
  function channelMention(id, ctx) {
    const info = CH.get(id);
    if (info) {
      const label = (info.kind === 'dm' || info.kind === 'gdm' ? '@' : '#') + info.name;
      // Inside a link label (masked link, embed title) a nested <a> is invalid: plain pill instead.
      const n = ctx && ctx.noLinks ? el('span', 'mention') : linkHash(defaultHash(info), 'mention');
      n.textContent = label;
      attr(n, 'dir', 'auto');
      return n;
    }
    const sp = el('span', 'mention', '#unknown-channel');
    attr(sp, 'title', 'Channel ' + id + ' is missing from the archive');
    return sp;
  }
  function customEmoji(name, id, ctx) {
    const p = ctx.emj && hasOwn(ctx.emj, id) ? ctx.emj[id] : null;
    if (isImagePath(p)) {
      const img = mediaEl('img', p, 'emoji');
      attr(img, 'alt', ':' + name + ':');
      attr(img, 'title', ':' + name + ':');
      attr(img, 'draggable', 'false');
      attr(img, 'decoding', 'async');
      return img;
    }
    return el('span', 'emoji-text', ':' + name + ':');
  }
  function timestampMention(unix, style) {
    const n = Number(unix);
    if (!Number.isFinite(n) || Math.abs(n) > 8.64e12) return null;
    const d = new Date(n * 1000);
    if (Number.isNaN(d.getTime())) return null;
    const st = style || 'f';
    return timeEl(d, st === 'R' ? relTime(d) : fmt(d, st), 'ts-mention');
  }

  // ============================================================================================ message rendering
  const SYS_ICON = {
    1: 'group', 2: 'group', 3: 'voice', 4: 'hash', 5: 'group', 6: 'pin', 7: 'join', 8: 'boost', 9: 'boost', 10: 'boost',
    11: 'boost', 12: 'announce', 18: 'thread', 21: 'thread', 27: 'stage', 28: 'stage', 29: 'stage', 31: 'stage', 46: 'poll',
  };

  function initial(name) {
    const ch = Array.from(String(name).trim())[0];
    return ch || '?';
  }
  function colorClass(seed) {
    let h = 0;
    const s = String(seed);
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return 'av-c' + (Math.abs(h) % 8);
  }
  function avatar(p, name, seed, cls) {
    const box = el('span', 'avatar ' + (cls || ''));
    attr(box, 'aria-hidden', 'true');
    if (isImagePath(p)) {
      const img = mediaEl('img', p, '');
      attr(img, 'alt', '');
      attr(img, 'loading', 'lazy');
      attr(img, 'decoding', 'async');
      box.appendChild(img);
    } else {
      box.classList.add(colorClass(seed || name));
      box.textContent = initial(name);
    }
    return box;
  }
  function guildIcon(g) {
    const box = el('span', 'guild-icon');
    attr(box, 'aria-hidden', 'true');
    if (g.icon) {
      const img = mediaEl('img', g.icon, '');
      attr(img, 'alt', '');
      box.appendChild(img);
    } else {
      const words = g.name.trim().split(/\s+/).slice(0, 3);
      box.textContent = words.map((w) => Array.from(w)[0] || '').join('') || '?';
    }
    return box;
  }
  function pinBadge() {
    const b = el('span', 'pin-badge');
    attr(b, 'title', 'Pinned message');
    b.append(icon('pin'), txt('Pinned'));
    return b;
  }
  const delBadge = () => badge('deleted', 'badge-del', 'This message was marked as deleted in Discord');
  function editedMark(d) {
    const s = el('span', 'edited', '(edited)');
    attr(s, 'title', 'Edited ' + fmt(d, 'full'));
    return s;
  }
  function daySep(d) {
    const s = el('div', 'day-sep');
    attr(s, 'role', 'separator');
    s.appendChild(timeEl(d, fmt(d, 'day'), ''));
    return s;
  }

  let pageMedia = 0;
  function renderMessages(list, msgs, chInfo) {
    pageNodes = PAGE_MAX_NODES;
    pageMedia = 0;
    try {
      renderMessageList(list, msgs, chInfo);
    } finally {
      pageNodes = Infinity;
    }
  }
  function renderMessageList(list, msgs, chInfo) {
    const frag = D.createDocumentFragment();
    const acct = isId(ACCOUNT.id) ? ACCOUNT.id : '';
    let prev = null;
    let prevDate = null;
    let prevDay = '';
    let count = 0;
    for (const raw of msgs) {
      const m = obj(raw);
      if (!m) continue;
      const d = toDate(m.ts);
      let newDay = false;
      if (d) {
        const k = dayKey(d);
        if (k !== prevDay) {
          frag.appendChild(daySep(d));
          prevDay = k;
          newDay = true;
        }
      }
      const compact = !!(
        prev && !newDay && d && prevDate && !str(m.sys) && !str(prev.sys) && !obj(m.ref) && isId(m.a) && m.a === prev.a &&
        d - prevDate >= 0 && d - prevDate < GROUP_MS
      );
      frag.appendChild(renderMessage(m, d, compact, chInfo, acct));
      prev = m;
      prevDate = d;
      count++;
    }
    list.textContent = '';
    if (!count) list.appendChild(el('p', 'empty', 'This page is empty.'));
    list.appendChild(frag);
  }

  function renderMessage(m, d, compact, chInfo, acct) {
    const art = el('article', 'msg');
    if (isId(m.id)) attr(art, 'id', 'm-' + m.id);
    const sys = str(m.sys);
    if (sys) {
      art.classList.add('msg--sys');
      const row = el('div', 'sys-line');
      row.appendChild(icon(Number.isInteger(m.ty) && hasOwn(SYS_ICON, m.ty) ? SYS_ICON[m.ty] : 'join', 'sys-ic'));
      const t = el('span', 'sys-text', sys);
      attr(t, 'dir', 'auto');
      row.appendChild(t);
      if (d) row.appendChild(timeEl(d, fmt(d, 'short'), 'msg-time'));
      art.appendChild(row);
      const th = obj(m.th);
      if (th) art.appendChild(threadLink(th));
      return art;
    }
    const ref = obj(m.ref);
    const deleted = m.del === true;
    const pinned = m.pin === true;
    if (compact) art.classList.add('msg--compact');
    if (ref) art.classList.add('has-reply');
    if (deleted) art.classList.add('msg--deleted');
    if (pinned) art.classList.add('msg--pinned');
    if (acct && arr(m.mn).indexOf(acct) !== -1) art.classList.add('msg--mention');
    if (ref) art.appendChild(renderReply(ref, chInfo));
    if (compact) {
      if (d) art.appendChild(timeEl(d, fmt(d, 'time'), 'msg-gutter-time'));
    } else {
      const u = user(m.a);
      const name = userName(m.a, m.an);
      art.appendChild(avatar(u ? u.a : null, name, isId(m.a) ? m.a : name, 'av-msg'));
      const head = el('div', 'msg-head');
      const nm = el('span', 'msg-author', name);
      attr(nm, 'dir', 'auto');
      if (u && str(u.u)) attr(nm, 'title', '@' + str(u.u));
      head.appendChild(nm);
      if (u && u.b === true) head.appendChild(badge('BOT', 'badge-bot', 'Bot account'));
      if (d) head.appendChild(timeEl(d, fmt(d, 'short'), 'msg-time'));
      if (pinned) head.appendChild(pinBadge());
      if (deleted) head.appendChild(delBadge());
      art.appendChild(head);
    }
    const body = el('div', 'msg-body');
    if (compact && (pinned || deleted)) {
      const row = el('div', 'msg-badges');
      if (pinned) row.appendChild(pinBadge());
      if (deleted) row.appendChild(delBadge());
      body.appendChild(row);
    }
    const emj = obj(m.emj);
    const c = str(m.c);
    const ed = toDate(m.ed);
    if (c) {
      const md = renderMarkdown(c, emj);
      if (ed) md.appendChild(editedMark(ed));
      body.appendChild(md);
    } else if (ed) {
      body.appendChild(editedMark(ed));
    }
    for (const f of arr(m.fw).slice(0, 5)) {
      const node = renderForward(f, emj);
      if (node) body.appendChild(node);
    }
    renderAttachments(body, m.at);
    renderEmbeds(body, m.em, emj);
    renderStickers(body, m.st);
    const poll = obj(m.poll);
    if (poll) body.appendChild(renderPoll(poll));
    const th = obj(m.th);
    if (th) body.appendChild(threadLink(th));
    renderReactions(body, m.re);
    art.appendChild(body);
    return art;
  }

  function renderReply(ref, chInfo) {
    const box = el('div', 'msg-reply');
    box.appendChild(icon('reply', 'reply-ic'));
    if (ref.missing === true || !isId(ref.id)) {
      box.appendChild(el('span', 'reply-missing', 'original message unavailable'));
      return box;
    }
    // Original in a channel that is not in the archive: preview only, nothing to jump to.
    const elsewhere = isId(ref.ch) && !CH.has(ref.ch);
    const btn = el(elsewhere ? 'span' : 'button', elsewhere ? 'reply-elsewhere' : 'reply-jump');
    if (elsewhere) {
      attr(btn, 'title', 'The original message is in a channel outside this archive');
    } else {
      attr(btn, 'type', 'button');
      attr(btn, 'data-ch', isId(ref.ch) ? ref.ch : chInfo.id);
      attr(btn, 'data-id', ref.id);
      attr(btn, 'title', 'Jump to the original message');
    }
    const u = user(ref.a);
    const name = isId(ref.a) ? userName(ref.a, '') : 'Unknown';
    btn.appendChild(avatar(u ? u.a : null, name, isId(ref.a) ? ref.a : name, 'av-xs'));
    const an = el('span', 'reply-author', '@' + name);
    attr(an, 'dir', 'auto');
    btn.appendChild(an);
    const snippet = str(ref.c).replace(/\s+/g, ' ').trim().slice(0, 200);
    const rt = el('span', 'reply-text', snippet || '(attachment)');
    attr(rt, 'dir', 'auto');
    btn.appendChild(rt);
    box.appendChild(btn);
    return box;
  }

  function renderForward(raw, emj) {
    const f = obj(raw);
    if (!f) return null;
    const box = el('div', 'fw');
    const label = el('div', 'fw-label');
    label.append(icon('forward'), txt('Forwarded'));
    box.appendChild(label);
    const inner = el('div', 'fw-body');
    const c = str(f.c);
    if (c) inner.appendChild(renderMarkdown(c, emj));
    renderAttachments(inner, f.at);
    renderEmbeds(inner, f.em, emj);
    const meta = el('div', 'fw-meta');
    const src = isId(f.ch) ? CH.get(f.ch) : null;
    if (src) {
      const a = linkHash(defaultHash(src), 'fw-src');
      a.append(txt('from ' + (src.kind === 'dm' || src.kind === 'gdm' ? '' : '#')), nameSpan(src.name, ''));
      meta.appendChild(a);
    } else if (isId(f.ch)) {
      meta.appendChild(el('span', '', 'from another channel'));
    }
    const d = toDate(f.ts);
    if (d) meta.appendChild(timeEl(d, fmt(d, 'short'), ''));
    if (meta.childNodes.length) inner.appendChild(meta);
    box.appendChild(inner);
    return box;
  }

  function renderAttachments(parent, list) {
    const items = arr(list);
    if (!items.length) return;
    const wrap = el('div', 'atts');
    for (const raw of items.slice(0, 50)) {
      const a = obj(raw);
      if (a) wrap.appendChild(renderAttachment(a));
    }
    parent.appendChild(wrap);
  }
  function attName(name) {
    const n = el('div', 'att-name', name);
    attr(n, 'dir', 'auto');
    return n;
  }
  function renderAttachment(a) {
    const name = str(a.n) || 'file';
    const sz = typeof a.sz === 'number' && Number.isFinite(a.sz) && a.sz >= 0 ? a.sz : null;
    const p = isMedia(a.p) ? a.p : null;
    if (!p) {
      const card = el('div', 'att att-missing');
      card.appendChild(icon('file', 'att-ic'));
      const info = el('div', 'att-info');
      info.appendChild(attName(name));
      const sk = typeof a.sk === 'string' && hasOwn(SKIP_LABEL, a.sk) ? SKIP_LABEL[a.sk] : '';
      info.appendChild(el('div', 'att-note', sk ? 'File was not downloaded (' + sk + ')' : 'File unavailable in the archive'));
      if (sz !== null) info.appendChild(el('div', 'att-size', bytes(sz)));
      card.appendChild(info);
      return card;
    }
    const ext = extOf(p);
    const w = nat(a.w);
    const h = nat(a.h);
    let node;
    if (IMG_EXT.has(ext) && w * h > MAX_INLINE_PIXELS) {
      node = fileCard(p, name, sz, `Preview unavailable for this large image (${num(w)} × ${num(h)} pixels).`);
    } else if (IMG_EXT.has(ext)) node = imageAttachment(p, name, a);
    else if (VIDEO_EXT.has(ext)) node = mediaAttachment('video', p, name, sz);
    else if (AUDIO_EXT.has(ext)) node = mediaAttachment('audio', p, name, sz);
    else node = fileCard(p, name, sz);
    return a.sp === true ? spoilerBox(node) : node;
  }
  // The first PAGE_MEDIA_PRELOAD media elements of a page read their metadata (duration, size); the rest wait for play.
  // Beyond that, a light "play" button stands in and builds the real player on click: thousands of native players
  // on one hostile page would take seconds to create.
  function mediaPlayer(tag, p, name) {
    const real = (preload) => {
      const m = mediaEl(tag, p, '');
      attr(m, 'controls', '');
      attr(m, 'preload', preload);
      if (tag === 'video') attr(m, 'playsinline', '');
      attr(m, 'aria-label', name);
      return m;
    };
    if (pageMedia++ < PAGE_MEDIA_PRELOAD) return real('metadata');
    const btn = el('button', 'btn media-placeholder');
    attr(btn, 'type', 'button');
    btn.append(icon('next'), txt(tag === 'video' ? 'Play video' : 'Play audio'));
    btn.addEventListener('click', () => {
      const m = real('metadata');
      btn.replaceWith(m);
      const played = m.play();
      if (played && typeof played.catch === 'function') played.catch(() => {});
    });
    return btn;
  }
  function imageAttachment(p, name, a) {
    const box = el('div', 'att att-image');
    const img = mediaEl('img', p, 'att-img');
    attr(img, 'alt', name);
    attr(img, 'loading', 'lazy');
    attr(img, 'decoding', 'async');
    const w = nat(a.w);
    const h = nat(a.h);
    if (w > 0 && h > 0 && w < 1e6 && h < 1e6) {
      const k = Math.min(1, 400 / w, 320 / h);
      attr(img, 'width', Math.max(1, Math.round(w * k)));
      attr(img, 'height', Math.max(1, Math.round(h * k)));
    }
    const link = linkMedia(p, 'att-img-link');
    if (link) {
      attr(link, 'title', name + ' (opens in a new tab)');
      link.appendChild(img);
      box.appendChild(link);
    } else {
      box.appendChild(img);
    }
    const cap = el('div', 'att-caption');
    const n = el('span', 'att-name', name);
    attr(n, 'dir', 'auto');
    cap.appendChild(n);
    const sz = typeof a.sz === 'number' && Number.isFinite(a.sz) && a.sz >= 0 ? bytes(a.sz) : '';
    if (sz) cap.appendChild(el('span', 'att-size', sz));
    box.appendChild(cap);
    return box;
  }
  function mediaAttachment(tag, p, name, sz) {
    const box = el('div', 'att att-' + tag);
    box.appendChild(mediaPlayer(tag, p, name));
    const cap = el('div', 'att-caption');
    const n = el('span', 'att-name', name);
    attr(n, 'dir', 'auto');
    cap.appendChild(n);
    if (sz !== null) cap.appendChild(el('span', 'att-size', bytes(sz)));
    const open = linkMedia(p, 'att-open');
    if (open) {
      open.textContent = 'Open';
      cap.appendChild(open);
    }
    box.appendChild(cap);
    return box;
  }
  function fileCard(p, name, sz, note) {
    const card = el('div', 'att att-file');
    card.appendChild(icon('file', 'att-ic'));
    const info = el('div', 'att-info');
    info.appendChild(attName(name));
    if (sz !== null) info.appendChild(el('div', 'att-size', bytes(sz)));
    if (note) info.appendChild(el('div', 'att-note', note));
    card.appendChild(info);
    const open = linkMedia(p, 'att-open btn-link');
    if (open) {
      open.textContent = 'Open';
      attr(open, 'title', 'Open ' + name + ' in a new tab');
      card.appendChild(open);
    } else {
      const note = el('div', 'att-note', 'Open this file type directly from the archive folder: ');
      note.appendChild(el('span', 'att-path', p));
      info.appendChild(note);
    }
    return card;
  }
  function spoilerBox(node) {
    const box = el('div', 'att spoiler-box is-spoiler');
    const inner = el('div', 'spoiler-inner');
    inner.inert = true;
    inner.appendChild(node);
    const cover = el('button', 'spoiler-cover');
    attr(cover, 'type', 'button');
    attr(cover, 'aria-label', 'Reveal spoiler attachment');
    cover.appendChild(el('span', 'spoiler-pill', 'SPOILER'));
    box.append(inner, cover);
    return box;
  }

  function renderEmbeds(parent, list, emj) {
    for (const raw of arr(list).slice(0, 10)) {
      const e = obj(raw);
      if (e) parent.appendChild(renderEmbed(e, emj));
    }
  }
  function embedPicture(x, cls, label) {
    const wrap = el('div', cls);
    if (isImagePath(x.p)) {
      const img = mediaEl('img', x.p, '');
      attr(img, 'alt', label);
      attr(img, 'loading', 'lazy');
      attr(img, 'decoding', 'async');
      const link = linkMedia(x.p, 'embed-img-link');
      if (link) {
        link.appendChild(img);
        wrap.appendChild(link);
      } else {
        wrap.appendChild(img);
      }
      return wrap;
    }
    if (isMedia(x.p) && VIDEO_EXT.has(extOf(x.p))) {
      wrap.appendChild(mediaPlayer('video', x.p, label));
      return wrap;
    }
    return null;
  }
  function remoteRow(label, url) {
    const a = linkHttp(url, null, 'embed-remote-link');
    if (!a) return null;
    const row = el('div', 'embed-remote');
    row.append(icon('link'), el('span', '', label + ' (not downloaded):'), a);
    return row;
  }
  function renderEmbed(e, emj) {
    const box = el('div', 'embed');
    const co = e.co;
    if (Number.isInteger(co) && co > 0 && co <= 0xffffff) box.style.borderLeftColor = '#' + co.toString(16).padStart(6, '0');
    const ty = str(e.ty);
    const im = obj(e.im);
    const th = obj(e.th);
    const au = obj(e.au);
    const fo = obj(e.fo);
    const pr = obj(e.pr);
    const vi = obj(e.vi);
    const title = str(e.ti);
    const desc = str(e.de);
    const fields = arr(e.fi).slice(0, 25);
    const ets = toDate(e.ts);
    const textual = title || desc || (au && str(au.n)) || fields.length || (fo && str(fo.t)) || ets;
    // Image / gifv embeds without text render as the bare picture (like Discord).
    if ((ty === 'image' || ty === 'gifv') && !textual) {
      const src = (th && (isMedia(th.p) ? th : null)) || (im && (isMedia(im.p) ? im : null));
      const pic = src ? embedPicture(src, 'embed-image', 'Image') : null;
      box.classList.add('embed--bare');
      if (pic) box.appendChild(pic);
      else {
        const row = remoteRow('Image', (th && th.u) || (im && im.u) || e.u);
        if (row) box.appendChild(row);
      }
      return box;
    }
    const main = el('div', 'embed-main');
    if (pr && str(pr.n)) {
      const p = el('div', 'embed-provider', str(pr.n));
      attr(p, 'dir', 'auto');
      main.appendChild(p);
    }
    // Embed author / title links show their real host too: the text comes from whoever made the embed.
    if (au && str(au.n)) {
      const row = el('div', 'embed-author');
      const name = stripBidi(str(au.n));
      row.appendChild(linkHttp(au.u, name, 'embed-author-link', true) || el('span', '', name));
      attr(row, 'dir', 'auto');
      main.appendChild(row);
    }
    if (title) {
      const row = el('div', 'embed-title');
      const label = renderInline(stripBidi(title), emj, true);
      row.appendChild(linkHttp(e.u, label, 'embed-title-link', true) || label);
      attr(row, 'dir', 'auto');
      main.appendChild(row);
    }
    if (desc) {
      const d = renderMarkdown(desc, emj);
      d.classList.add('embed-desc');
      main.appendChild(d);
    }
    if (fields.length) {
      const grid = el('div', 'embed-fields');
      for (const raw of fields) {
        const f = obj(raw);
        if (!f) continue;
        const cell = el('div', f.il === true ? 'embed-field inline' : 'embed-field');
        const n = el('div', 'embed-field-name');
        attr(n, 'dir', 'auto');
        n.appendChild(renderInline(str(f.n), emj, true));
        const v = renderMarkdown(str(f.v), emj);
        v.classList.add('embed-field-value');
        cell.append(n, v);
        grid.appendChild(cell);
      }
      main.appendChild(grid);
    }
    if (im) {
      const pic = embedPicture(im, 'embed-image', 'Embedded image');
      const node = pic || remoteRow('Image', im.u);
      if (node) main.appendChild(node);
    }
    if (vi) {
      const row = remoteRow('Video', vi.u);
      if (row) main.appendChild(row);
    }
    let thumb = null;
    if (th) {
      thumb = embedPicture(th, 'embed-thumb', 'Thumbnail');
      if (!thumb) {
        const row = remoteRow('Thumbnail', th.u);
        if (row) main.appendChild(row);
      }
    }
    if ((fo && str(fo.t)) || ets) {
      const foot = el('div', 'embed-footer');
      attr(foot, 'dir', 'auto');
      if (fo && str(fo.t)) foot.appendChild(el('span', '', str(fo.t)));
      if (fo && str(fo.t) && ets) foot.appendChild(txt(' • '));
      if (ets) foot.appendChild(timeEl(ets, fmt(ets, 'short'), ''));
      main.appendChild(foot);
    }
    box.appendChild(main);
    if (thumb) {
      box.classList.add('has-thumb');
      box.appendChild(thumb);
    }
    return box;
  }

  function renderStickers(parent, list) {
    for (const raw of arr(list).slice(0, 3)) {
      const s = obj(raw);
      if (!s) continue;
      const name = str(s.n) || 'sticker';
      if (isImagePath(s.p)) {
        const img = mediaEl('img', s.p, 'sticker');
        attr(img, 'alt', 'Sticker: ' + name);
        attr(img, 'title', name);
        attr(img, 'width', 160);
        attr(img, 'height', 160);
        attr(img, 'loading', 'lazy');
        parent.appendChild(img);
      } else {
        const box = el('div', 'sticker-missing');
        box.appendChild(el('span', 'sticker-label', 'Sticker:'));
        const n = el('span', 'sticker-name', name);
        attr(n, 'dir', 'auto');
        box.appendChild(n);
        parent.appendChild(box);
      }
    }
  }
  function renderReactions(parent, list) {
    const items = arr(list).slice(0, 40);
    if (!items.length) return;
    const row = el('div', 'reactions');
    for (const raw of items) {
      const r = obj(raw);
      if (!r) continue;
      const count = nat(r.c);
      const name = str(r.n);
      const custom = isId(r.id);
      const chip = el('span', r.me === true ? 'reaction me' : 'reaction');
      let label;
      if (custom) {
        label = ':' + (name || 'emoji') + ':';
        if (isImagePath(r.p)) {
          const img = mediaEl('img', r.p, 'emoji');
          attr(img, 'alt', label);
          chip.appendChild(img);
        } else {
          chip.appendChild(el('span', 'reaction-name', label));
        }
      } else {
        label = str(r.e) || name || '?';
        chip.appendChild(el('span', 'reaction-emoji', label));
      }
      chip.appendChild(el('span', 'reaction-count', num(count)));
      attr(chip, 'title', label + ': ' + num(count) + (r.me === true ? ' (including this account)' : ''));
      row.appendChild(chip);
    }
    parent.appendChild(row);
  }
  function renderPoll(p) {
    const box = el('div', 'poll');
    const q = el('div', 'poll-q', str(p.q) || 'Poll');
    attr(q, 'dir', 'auto');
    box.appendChild(q);
    const answers = arr(p.ans).slice(0, 20).map(obj).filter(Boolean);
    const total = answers.reduce((s, a) => s + nat(a.c), 0);
    const ul = el('ul', 'poll-answers');
    for (const a of answers) {
      const c = nat(a.c);
      const pct = total ? Math.round((c / total) * 100) : 0;
      const li = el('li', 'poll-ans');
      const row = el('div', 'poll-ans-row');
      const t = el('span', 'poll-ans-text', str(a.t) || '?');
      attr(t, 'dir', 'auto');
      row.append(t, el('span', 'poll-ans-count', num(c) + ' suara · ' + pct + '%'));
      const bar = el('progress', 'poll-bar');
      attr(bar, 'max', Math.max(total, 1));
      attr(bar, 'value', c);
      attr(bar, 'aria-label', (str(a.t) || '?') + ': ' + pct + '%');
      li.append(row, bar);
      ul.appendChild(li);
    }
    box.appendChild(ul);
    const meta = el('div', 'poll-meta', 'Poll · ' + num(total) + ' votes');
    const exp = toDate(p.exp);
    if (exp) {
      meta.appendChild(txt(exp.getTime() < Date.now() ? ' · ended ' : ' · ends '));
      meta.appendChild(timeEl(exp, fmt(exp, 'short'), ''));
    }
    box.appendChild(meta);
    return box;
  }
  function threadLink(th) {
    const id = isId(th.id) ? th.id : '';
    const info = id ? CH.get(id) : null;
    const name = str(th.n) || (info ? info.name : '') || 'thread';
    const count = nat(th.c) || (info ? info.count : 0);
    const node = info ? linkHash(defaultHash(info), 'thread-link') : el('span', 'thread-link');
    node.append(icon('thread'), el('span', 'thread-link-label', 'Thread:'), nameSpan(name, 'thread-link-name'), txt(' — ' + num(count) + ' messages'));
    if (!info) node.appendChild(el('span', 'muted', '(missing from the archive)'));
    return node;
  }

  // ============================================================================================ app shell
  const ui = {};
  let activeAnchor = null;
  let navToken = 0;
  let current = { view: '', ch: '', page: 0, list: null };
  let scrollIntent = '';
  let pendingMark = '';
  let toastTimer = 0;

  function iconButton(name, label, cls) {
    const b = el('button', 'icon-btn ' + (cls || ''));
    attr(b, 'type', 'button');
    attr(b, 'aria-label', label);
    attr(b, 'title', label);
    b.appendChild(icon(name));
    return b;
  }
  function searchField(id, placeholder, value) {
    const form = el('form', 'field');
    attr(form, 'role', 'search');
    const lab = el('label', 'sr-only', 'Search the archive');
    attr(lab, 'for', id);
    const input = el('input');
    attr(input, 'id', id);
    attr(input, 'type', 'search');
    attr(input, 'placeholder', placeholder);
    attr(input, 'autocomplete', 'off');
    attr(input, 'spellcheck', 'false');
    attr(input, 'enterkeyhint', 'search');
    input.value = value || '';
    const btn = el('button', 'icon-btn');
    attr(btn, 'type', 'submit');
    attr(btn, 'aria-label', 'Search');
    attr(btn, 'title', 'Search');
    btn.appendChild(icon('search'));
    form.append(lab, input, btn);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = input.value.trim();
      if (!q) {
        input.focus();
        return;
      }
      // Cut by code points: a cut through an emoji's surrogate pair would make encodeURIComponent throw.
      go('#/s/' + encodeURIComponent(Array.from(q).slice(0, 500).join('')));
    });
    return { form, input };
  }

  function buildShell() {
    const app = el('div', 'app');
    attr(app, 'id', 'app');
    ui.app = app;

    const top = el('header', 'topbar');
    ui.menuBtn = iconButton('menu', 'Open menu', 'menu-btn');
    attr(ui.menuBtn, 'aria-controls', 'sidebar');
    attr(ui.menuBtn, 'aria-expanded', 'false');
    ui.topTitle = el('div', 'topbar-title', 'Discord Archive');
    top.append(ui.menuBtn, ui.topTitle);

    const side = el('aside', 'sidebar');
    attr(side, 'id', 'sidebar');
    attr(side, 'aria-label', 'Archive navigation');
    ui.side = side;

    const head = el('div', 'sb-head');
    const acc = linkHash('#/', 'sb-account');
    const accName = str(ACCOUNT.globalName) || str(ACCOUNT.username) || 'Account';
    acc.appendChild(avatar(ACCOUNT.avatar, accName, isId(ACCOUNT.id) ? ACCOUNT.id : accName, 'av-md'));
    const accText = el('span', 'sb-account-text');
    accText.appendChild(nameSpan(accName, 'sb-account-name'));
    const gen = toDate(MAN.generatedAt);
    const sub = (str(ACCOUNT.username) ? '@' + str(ACCOUNT.username) : '') + (gen ? (str(ACCOUNT.username) ? ' · ' : '') + 'exported ' + fmt(gen, 'date') : '');
    accText.appendChild(el('span', 'sb-account-sub', sub || 'Discord Archive'));
    acc.appendChild(accText);
    attr(acc, 'title', 'Archive summary');
    ui.themeBtn = iconButton('moon', 'Change theme', 'theme-btn');
    ui.closeBtn = iconButton('close', 'Close menu', 'sb-close');
    head.append(acc, ui.themeBtn, ui.closeBtn);

    const tools = el('div', 'sb-tools');
    const s = searchField('q', 'Search the archive…', '');
    ui.searchInput = s.input;
    const filt = el('div', 'field');
    filt.appendChild(icon('filter', 'field-ic'));
    const flab = el('label', 'sr-only', 'Filter by channel name');
    attr(flab, 'for', 'flt');
    const finput = el('input');
    attr(finput, 'id', 'flt');
    attr(finput, 'type', 'search');
    attr(finput, 'placeholder', 'Filter by channel name…');
    attr(finput, 'autocomplete', 'off');
    attr(finput, 'spellcheck', 'false');
    filt.append(flab, finput);
    ui.filterInput = finput;
    tools.append(s.form, filt);

    const scroll = el('div', 'sb-scroll');
    ui.sbScroll = scroll;
    ui.tree = el('nav', 'sb-tree');
    attr(ui.tree, 'aria-label', 'Conversations and channels');
    ui.filterRes = el('nav', 'sb-filter');
    attr(ui.filterRes, 'aria-label', 'Channel filter results');
    ui.filterRes.hidden = true;
    scroll.append(ui.tree, ui.filterRes);
    side.append(head, tools, scroll);

    ui.backdrop = el('button', 'backdrop');
    attr(ui.backdrop, 'type', 'button');
    attr(ui.backdrop, 'aria-label', 'Close menu');
    attr(ui.backdrop, 'tabindex', '-1');

    ui.main = el('main', 'main');
    attr(ui.main, 'id', 'main');
    attr(ui.main, 'tabindex', '-1');

    ui.toast = el('div', 'toast');
    attr(ui.toast, 'role', 'status');
    attr(ui.toast, 'aria-live', 'polite');
    ui.toast.hidden = true;

    app.append(top, side, ui.backdrop, ui.main);
    D.body.append(app, ui.toast);
  }

  // ---------------------------------------------------------------------------------------------- sidebar tree
  function countLabel(info) {
    if (info.status !== 'ok' && info.count === 0) return el('span', 'sb-status', STATUS[info.status].short);
    if (info.count === 0 && info.threads.length) return el('span', 'count', num(info.threads.length) + (isForumLike(info) ? ' post' : ' thread'));
    const c = el('span', 'count', num(info.count));
    attr(c, 'title', num(info.count) + ' messages');
    return c;
  }
  function itemAnchor(info, cls) {
    const a = linkHash(defaultHash(info), 'sb-item ' + cls);
    attr(a, 'data-ch', info.id);
    if (info.status !== 'ok') a.classList.add('is-muted');
    info.a = a;
    return a;
  }
  function dmItem(d) {
    const li = el('li');
    const a = itemAnchor(d, 'sb-dm');
    if (d.kind === 'dm') {
      const r = d.recipients[0];
      const u = user(r);
      a.appendChild(d.icon ? avatar(d.icon, d.name, d.id, 'av-sm') : avatar(u ? u.a : null, d.name, r || d.id, 'av-sm'));
    } else if (d.icon) {
      a.appendChild(avatar(d.icon, d.name, d.id, 'av-sm'));
    } else {
      const g = el('span', 'avatar av-sm ' + colorClass(d.id));
      attr(g, 'aria-hidden', 'true');
      g.appendChild(icon('group'));
      a.appendChild(g);
    }
    a.append(nameSpan(d.name), countLabel(d));
    li.appendChild(a);
    return li;
  }
  function buildTree() {
    const nav = ui.tree;
    nav.textContent = '';
    const sec = el('section', 'sb-sec sb-sec-dms');
    const title = el('h2', 'sb-sec-title');
    title.append(el('span', '', 'Direct Messages'), el('span', 'count', num(DMS.length)));
    sec.appendChild(title);
    const ul = el('ul', 'sb-list');
    for (const d of DMS.slice(0, DM_RENDER_LIMIT)) ul.appendChild(dmItem(d));
    sec.appendChild(ul);
    if (DMS.length > DM_RENDER_LIMIT) {
      const more = el('button', 'sb-more', 'Show ' + num(DMS.length - DM_RENDER_LIMIT) + ' more conversations');
      attr(more, 'type', 'button');
      more.addEventListener('click', () => {
        for (const d of DMS.slice(DM_RENDER_LIMIT)) ul.appendChild(dmItem(d));
        more.remove();
        if (current.ch) setActive(CH.get(current.ch));
      });
      sec.appendChild(more);
    }
    if (!DMS.length) sec.appendChild(el('p', 'sb-empty', 'No direct messages.'));
    nav.appendChild(sec);
    if (GUILDS.length) {
      const st = el('h2', 'sb-sec-title');
      st.append(el('span', '', 'Server'), el('span', 'count', num(GUILDS.length)));
      nav.appendChild(st);
    }
    const expand = CH.size <= BIG_ARCHIVE;
    for (const g of GUILDS) nav.appendChild(guildBlock(g, expand));
  }
  function guildBlock(g, expanded) {
    const sec = el('section', 'sb-guild');
    attr(sec, 'data-guild', g.id);
    const btn = el('button', 'sb-guild-head');
    attr(btn, 'type', 'button');
    attr(btn, 'aria-controls', 'g-' + g.id);
    btn.append(guildIcon(g), nameSpan(g.name, 'sb-guild-name'));
    if (g.lost) btn.appendChild(badge('left', 'badge-lost', 'This account is no longer in this server'));
    btn.appendChild(icon('chevron', 'chev'));
    const body = el('div', 'sb-guild-body');
    attr(body, 'id', 'g-' + g.id);
    sec.append(btn, body);
    let built = false;
    const setOpen = (open) => {
      if (open && !built) {
        built = true;
        fillGuild(g, body);
      }
      attr(btn, 'aria-expanded', open ? 'true' : 'false');
      body.hidden = !open;
    };
    btn.addEventListener('click', () => setOpen(btn.getAttribute('aria-expanded') !== 'true'));
    g.ensure = () => setOpen(true);
    setOpen(expanded);
    return sec;
  }
  function fillGuild(g, body) {
    if (g.loose.length) body.appendChild(channelList(g.loose));
    for (const cat of g.cats) {
      const wrap = el('div', 'sb-cat');
      const b = el('button', 'sb-cat-head');
      attr(b, 'type', 'button');
      attr(b, 'aria-expanded', 'true');
      attr(b, 'aria-controls', 'c-' + cat.id);
      b.append(icon('chevron', 'chev'), nameSpan(cat.name, 'sb-cat-name'));
      const list = channelList(cat.channels);
      attr(list, 'id', 'c-' + cat.id);
      const setOpen = (open) => {
        attr(b, 'aria-expanded', open ? 'true' : 'false');
        list.hidden = !open;
      };
      b.addEventListener('click', () => setOpen(b.getAttribute('aria-expanded') !== 'true'));
      cat.ensure = () => setOpen(true);
      wrap.append(b, list);
      body.appendChild(wrap);
    }
    if (!g.loose.length && !g.cats.length) body.appendChild(el('p', 'sb-empty', 'No archived channels.'));
  }
  function channelList(channels) {
    const ul = el('ul', 'sb-list');
    for (const info of channels) ul.appendChild(channelItem(info));
    return ul;
  }
  function channelItem(info) {
    const li = el('li');
    const row = el('div', 'sb-row');
    const a = itemAnchor(info, 'sb-ch');
    attr(a, 'data-kind', String(info.type));
    a.append(icon(chIcon(info), 'ch-ic'), nameSpan(info.name));
    if (info.nsfw) a.appendChild(badge('NSFW', '', 'Channel NSFW'));
    a.appendChild(countLabel(info));
    attr(a, 'title', (TYPE_LABEL[info.type] || 'Channel') + ': ' + info.name);
    row.appendChild(a);
    li.appendChild(row);
    if (info.threads.length) {
      const n = info.threads.length;
      const word = isForumLike(info) ? 'post' : 'thread';
      const tb = el('button', 'sb-thr-toggle');
      attr(tb, 'type', 'button');
      attr(tb, 'aria-controls', 't-' + info.id);
      attr(tb, 'aria-label', 'Show ' + num(n) + ' ' + word + (n === 1 ? '' : 's') + ' in ' + info.name);
      attr(tb, 'title', n + ' ' + word);
      tb.append(icon('chevron', 'chev'), el('span', '', num(n)));
      row.appendChild(tb);
      const ul = el('ul', 'sb-threads');
      attr(ul, 'id', 't-' + info.id);
      li.appendChild(ul);
      // Built lazily and in batches (a channel can have thousands of threads).
      let shown = 0;
      const moreLi = el('li');
      const moreBtn = el('button', 'sb-more');
      attr(moreBtn, 'type', 'button');
      moreLi.appendChild(moreBtn);
      const showUpTo = (count) => {
        const target = Math.min(count, n);
        moreLi.remove();
        while (shown < target) ul.appendChild(threadItem(info.threads[shown++]));
        if (shown < n) {
          moreBtn.textContent = 'Show ' + num(n - shown) + ' more ' + word + (n - shown === 1 ? '' : 's');
          ul.appendChild(moreLi);
        }
      };
      moreBtn.addEventListener('click', () => showUpTo(shown + THREAD_BATCH));
      const setOpen = (open) => {
        if (open && !shown) showUpTo(THREAD_BATCH);
        attr(tb, 'aria-expanded', open ? 'true' : 'false');
        ul.hidden = !open;
      };
      tb.addEventListener('click', () => setOpen(tb.getAttribute('aria-expanded') !== 'true'));
      info.openThreads = setOpen;
      info.showThread = (t) => {
        const i = info.threads.indexOf(t);
        if (i >= shown) showUpTo(i + 1);
      };
      setOpen(false);
    }
    return li;
  }
  function threadItem(t) {
    const li = el('li');
    const a = itemAnchor(t, 'sb-thread');
    attr(a, 'data-kind', String(t.type));
    a.append(icon('thread', 'ch-ic'), nameSpan(t.name));
    if (t.archived) a.appendChild(badge('archived', 'badge-arch', 'Archived thread'));
    if (t.type === 12) a.appendChild(badge('private', 'badge-arch', 'Private thread'));
    a.appendChild(countLabel(t));
    li.appendChild(a);
    return li;
  }
  function ensureVisibleIn(container, node) {
    const c = container.getBoundingClientRect();
    const r = node.getBoundingClientRect();
    if (!c.height || !r.height) return;
    if (r.top < c.top) container.scrollTop -= c.top - r.top + 12;
    else if (r.bottom > c.bottom) container.scrollTop += r.bottom - c.bottom + 12;
  }
  function setActive(info) {
    if (activeAnchor) activeAnchor.removeAttribute('aria-current');
    activeAnchor = null;
    if (!info) return;
    if (info.guild && info.guild.ensure) info.guild.ensure();
    const owner = info.kind === 'thread' ? info.parent : info;
    if (owner && owner.cat && owner.cat.ensure) owner.cat.ensure();
    if (info.kind === 'thread' && info.parent && info.parent.openThreads) {
      info.parent.openThreads(true);
      info.parent.showThread(info);
    }
    const a = info.a;
    if (a && a.isConnected) {
      attr(a, 'aria-current', 'page');
      activeAnchor = a;
      if (!ui.tree.hidden) ensureVisibleIn(ui.sbScroll, a);
    }
  }

  // ---------------------------------------------------------------------------------------------- sidebar filter
  function applyFilter(raw) {
    const q = raw.trim().toLowerCase();
    const box = ui.filterRes;
    box.textContent = '';
    if (!q) {
      box.hidden = true;
      ui.tree.hidden = false;
      if (current.ch) setActive(CH.get(current.ch));
      return;
    }
    const hits = [];
    for (const info of ORDER) {
      if (info.name.toLowerCase().indexOf(q) !== -1) {
        hits.push(info);
        if (hits.length >= FILTER_MAX) break;
      }
    }
    const title = el('h2', 'sb-sec-title');
    title.append(el('span', '', 'Filter results'), el('span', 'count', num(hits.length) + (hits.length >= FILTER_MAX ? '+' : '')));
    box.appendChild(title);
    if (!hits.length) box.appendChild(el('p', 'sb-empty', 'No matching channels.'));
    const ul = el('ul', 'sb-list');
    for (const info of hits) {
      const li = el('li', 'sb-filter-item');
      const a = linkHash(defaultHash(info), 'sb-item');
      attr(a, 'data-ch', info.id);
      a.appendChild(icon(chIcon(info), 'ch-ic'));
      const t = el('span', 'sb-filter-text');
      t.appendChild(nameSpan(info.name));
      const path = el('span', 'sb-path', chPath(info));
      attr(path, 'dir', 'auto');
      t.appendChild(path);
      a.append(t, countLabel(info));
      li.appendChild(a);
      ul.appendChild(li);
    }
    box.appendChild(ul);
    ui.tree.hidden = true;
    box.hidden = false;
  }

  // ---------------------------------------------------------------------------------------------- drawer + toast
  const isDrawerMode = () => {
    try {
      return W.matchMedia('(max-width: 760px)').matches;
    } catch (e) {
      return false;
    }
  };
  function openDrawer() {
    ui.app.classList.add('drawer-open');
    attr(ui.menuBtn, 'aria-expanded', 'true');
    setTimeout(() => {
      if (ui.app.classList.contains('drawer-open')) (activeAnchor || ui.closeBtn).focus({ preventScroll: true });
    }, 30);
  }
  function closeDrawer(restoreFocus) {
    if (!ui.app.classList.contains('drawer-open')) return;
    ui.app.classList.remove('drawer-open');
    attr(ui.menuBtn, 'aria-expanded', 'false');
    if (restoreFocus) ui.menuBtn.focus({ preventScroll: true });
  }
  function toast(message, sticky) {
    clearTimeout(toastTimer);
    ui.toast.textContent = message;
    ui.toast.hidden = false;
    if (!sticky) toastTimer = setTimeout(() => (ui.toast.hidden = true), 3500);
  }
  function hideToast() {
    clearTimeout(toastTimer);
    ui.toast.hidden = true;
  }

  // ---------------------------------------------------------------------------------------------- theme
  function storedTheme() {
    try {
      const v = W.localStorage.getItem(THEME_KEY);
      return v === 'light' || v === 'dark' ? v : '';
    } catch (e) {
      return '';
    }
  }
  function systemDark() {
    try {
      return W.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch (e) {
      return false;
    }
  }
  function effectiveTheme() {
    const forced = D.documentElement.getAttribute('data-theme');
    return forced === 'light' || forced === 'dark' ? forced : systemDark() ? 'dark' : 'light';
  }
  function applyTheme(t) {
    if (t === 'light' || t === 'dark') attr(D.documentElement, 'data-theme', t);
    else D.documentElement.removeAttribute('data-theme');
    if (ui.themeBtn) {
      const dark = effectiveTheme() === 'dark';
      const label = dark ? 'Use light theme' : 'Use dark theme';
      attr(ui.themeBtn, 'aria-label', label);
      attr(ui.themeBtn, 'title', label);
      ui.themeBtn.replaceChildren(icon(dark ? 'sun' : 'moon'));
    }
  }
  function toggleTheme() {
    const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try {
      W.localStorage.setItem(THEME_KEY, next);
    } catch (e) {
      /* storage blocked (private window, file:// policy): the toggle still works for this visit */
    }
  }

  // ---------------------------------------------------------------------------------------------- views
  function setView(node, title) {
    ui.main.textContent = '';
    ui.main.appendChild(node);
    ui.main.scrollTop = 0;
    D.title = (title ? title + ' · ' : '') + 'Discord Archive';
    ui.topTitle.textContent = title || 'Discord Archive';
  }
  function panel(iconName, title, text) {
    const p = el('section', 'panel');
    const h = el('h2');
    h.append(icon(iconName), txt(title));
    p.appendChild(h);
    if (text) p.appendChild(el('p', '', text));
    return p;
  }

  function showHome() {
    current = { view: 'home', ch: '', page: 0, list: null };
    setActive(null);
    const view = el('div', 'view');
    const home = el('div', 'home');
    const accName = str(ACCOUNT.globalName) || str(ACCOUNT.username) || 'Account';
    const h = el('h1');
    h.appendChild(txt('Discord Archive: '));
    h.appendChild(nameSpan(accName, ''));
    home.appendChild(h);
    const app = obj(MAN.app) || {};
    const gen = toDate(MAN.generatedAt);
    const intro = 'Exported' + (gen ? ' ' + fmt(gen, 'full') : '') + (str(app.name) ? ' with ' + str(app.name) + (str(app.version) ? ' ' + str(app.version) : '') : '') + '.';
    home.appendChild(el('p', '', intro));
    const counts = obj(MAN.counts) || {};
    if (MAN.partial === true) {
      const skipped = [
        nat(counts.partialChannels) && num(counts.partialChannels) + ' incomplete channel histories',
        nat(counts.failedThreadLists) && num(counts.failedThreadLists) + ' failed thread listings',
        nat(counts.mediaSkipped) && num(counts.mediaSkipped) + ' skipped media files',
      ].filter(Boolean);
      home.appendChild(el('p', 'banner', 'Partial archive' + (skipped.length ? ' · ' + skipped.join(' · ') : '')));
    }
    const totalMsgs = Array.from(CH.values()).reduce((s, c) => s + c.count, 0);
    const threadCount = Array.from(CH.values()).filter((c) => c.kind === 'thread').length;
    const stats = [
      ['Messages', hasOwn(counts, 'messages') ? nat(counts.messages) : totalMsgs],
      ['Direct messages', hasOwn(counts, 'dms') ? nat(counts.dms) : DMS.length],
      ['Server', hasOwn(counts, 'guilds') ? nat(counts.guilds) : GUILDS.length],
      ['Channel', hasOwn(counts, 'channels') ? nat(counts.channels) : GUILDS.reduce((s, g) => s + g.channels, 0)],
      ['Thread', hasOwn(counts, 'threads') ? nat(counts.threads) : threadCount],
      ['File', nat(counts.media)],
      ['Users', hasOwn(counts, 'users') ? nat(counts.users) : Object.keys(USERS).length],
    ];
    const dl = el('dl', 'stats');
    for (const [k, v] of stats) {
      const box = el('div', 'stat');
      box.append(el('dt', '', k), el('dd', '', num(v)));
      dl.appendChild(box);
    }
    home.appendChild(dl);
    const opt = obj(MAN.options) || {};
    const kv = el('dl', 'kv');
    const row = (k, v) => kv.append(el('dt', '', k), el('dd', '', v));
    const from = toDate(opt.from);
    const to = toDate(opt.to);
    row('Scope', opt.scope === 'range' ? 'Date range' + (from ? ' from ' + fmt(from, 'date') : '') + (to ? ' to ' + fmt(to, 'date') : '') : 'All messages');
    row('Media files', opt.includeMedia === false ? 'Excluded' : 'Included' + (nat(counts.mediaSkipped) ? ' (' + num(nat(counts.mediaSkipped)) + ' files were not downloaded)' : ''));
    row('Server', Array.isArray(opt.guildIds) ? num(opt.guildIds.length) + ' selected servers' : 'All servers');
    row('Format', str(MAN.format) || '?');
    home.appendChild(kv);
    if (str(MAN.format) && str(MAN.format) !== FORMAT) {
      home.appendChild(el('p', 'banner', 'This archive uses format ' + str(MAN.format) + ', which is newer than this viewer supports. Some content may be missing.'));
    }
    home.appendChild(
      el('p', 'muted', 'Choose a conversation or channel in the sidebar, or search the archive. The viewer works entirely offline.'),
    );
    const actions = el('div', 'panel-actions');
    const sb = el('button', 'btn menu-open');
    attr(sb, 'type', 'button');
    sb.append(icon('menu'), txt('Open channel list'));
    sb.addEventListener('click', openDrawer);
    if (isDrawerMode()) actions.appendChild(sb);
    if (actions.childNodes.length) home.appendChild(actions);
    view.appendChild(home);
    setView(view, '');
  }

  function crumbs(info) {
    const c = el('div', 'crumbs');
    if (info.kind === 'dm' || info.kind === 'gdm') {
      c.appendChild(el('span', '', 'Direct Messages'));
      return c;
    }
    if (info.guild) {
      c.appendChild(nameSpan(info.guild.name, ''));
      if (info.guild.lost) c.appendChild(badge('left', 'badge-lost', 'This account is no longer in this server'));
    }
    if (info.cat) {
      c.appendChild(txt('›'));
      c.appendChild(nameSpan(info.cat.name, ''));
    }
    if (info.kind === 'thread' && info.parent) {
      c.appendChild(txt('›'));
      const a = linkHash(defaultHash(info.parent), '');
      a.append(txt('#'), nameSpan(info.parent.name, ''));
      c.appendChild(a);
    }
    return c;
  }
  function channelHeader(info, page) {
    const head = el('header', 'ch-head');
    head.appendChild(crumbs(info));
    const h = el('h1', 'ch-title');
    h.appendChild(icon(chIcon(info)));
    h.appendChild(nameSpan(info.name, 'ch-title-text'));
    if (info.archived) h.appendChild(badge('archived', 'badge-arch', 'Archived thread'));
    if (info.type === 12) h.appendChild(badge('private', 'badge-arch', 'Private thread'));
    if (info.nsfw) h.appendChild(badge('NSFW', '', 'Channel NSFW'));
    head.appendChild(h);
    if (info.tags.length) {
      const tags = el('div', 'tags');
      for (const t of info.tags) {
        const s = el('span', 'tag', t);
        attr(s, 'dir', 'auto');
        tags.appendChild(s);
      }
      head.appendChild(tags);
    }
    if (info.topic) {
      const t = el('div', 'ch-topic');
      t.appendChild(renderMarkdown(info.topic, null));
      head.appendChild(t);
    }
    const meta = el('div', 'ch-meta');
    if (info.kind === 'dm' || info.kind === 'gdm') {
      const names = info.recipients.map((r) => userName(r)).join(', ');
      if (names) {
        const s = el('span', '', 'With: ' + names);
        attr(s, 'dir', 'auto');
        meta.appendChild(s);
      }
    } else {
      meta.appendChild(el('span', '', TYPE_LABEL[info.type] || 'Channel'));
    }
    meta.appendChild(el('span', 'ch-count', num(info.count) + ' messages'));
    if (info.first && info.last) meta.appendChild(el('span', 'ch-range', fmt(info.first, 'date') + ' – ' + fmt(info.last, 'date')));
    head.appendChild(meta);
    if (info.historyStop === 'limit') {
      const limit = nat(obj(MAN.options)?.serverChannelLimit);
      const scope = limit ? 'up to ' + num(limit) + ' of the most recent messages' : 'only the most recent messages';
      head.appendChild(el('p', 'banner', 'This archive includes ' + scope + ' in the date range.'));
    }
    if (info.historyStop === 'stalled') head.appendChild(el('p', 'banner', 'This channel’s history is incomplete because Discord stopped returning older pages.'));
    if (info.threadDiscovery && [info.threadDiscovery.active, info.threadDiscovery.archived].some((entry) => obj(entry)?.status === 'error')) {
      head.appendChild(el('p', 'banner', 'Solo could not load some thread listings for this channel.'));
    }
    if (page) head.appendChild(pager(info, page, 'top'));
    return head;
  }
  function pager(info, page, where) {
    const nav = el('nav', 'pager ' + where);
    attr(nav, 'aria-label', where === 'top' ? 'Message pages' : 'Message pages (bottom)');
    const mk = (label, iconName, target, intent, cls, iconFirst) => {
      const b = el('button', 'pg-btn ' + cls);
      attr(b, 'type', 'button');
      attr(b, 'aria-label', label);
      const t = el('span', cls === 'pg-first' || cls === 'pg-last' ? 'pg-text' : '', label);
      if (iconFirst) b.append(icon(iconName), t);
      else b.append(t, icon(iconName));
      if (target < 1 || target > info.pages || target === page) b.disabled = true;
      else b.addEventListener('click', () => go(hashCh(info.id, target), intent));
      return b;
    };
    nav.append(
      mk('First', 'first', 1, 'top', 'pg-first', true),
      mk('Older', 'prev', page - 1, 'bottom', 'pg-prev', true),
      el('span', 'pg-label', 'Page ' + num(page) + ' of ' + num(info.pages)),
      mk('Newer', 'next', page + 1, 'top', 'pg-next', false),
      mk('Last', 'last', info.pages, 'bottom', 'pg-last', false),
    );
    if (info.pages > 2 && where === 'top') {
      const form = el('form', 'pg-jump');
      const lab = el('label', '', 'Go to page');
      const inp = el('input');
      attr(inp, 'type', 'number');
      attr(inp, 'min', 1);
      attr(inp, 'max', info.pages);
      attr(inp, 'inputmode', 'numeric');
      lab.appendChild(inp);
      const b = el('button', 'pg-btn', 'Open');
      attr(b, 'type', 'submit');
      form.append(lab, b);
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const n = parseInt(inp.value, 10);
        if (n >= 1 && n <= info.pages) go(hashCh(info.id, n), 'top');
      });
      nav.appendChild(form);
    }
    return nav;
  }

  function showNotFound(id) {
    current = { view: 'missing', ch: id, page: 0, list: null };
    setActive(null);
    const view = el('div', 'view');
    const p = panel('alert', 'Not found', 'This channel or conversation is missing from the archive.');
    const actions = el('div', 'panel-actions');
    const home = linkHash('#/', 'btn');
    home.append(icon('home'), txt('Back to archive summary'));
    actions.appendChild(home);
    p.appendChild(actions);
    view.appendChild(p);
    setView(view, 'Not found');
  }
  function showStatus(info) {
    current = { view: 'status', ch: info.id, page: 0, list: null };
    const view = el('div', 'view');
    view.appendChild(channelHeader(info, 0));
    const st = info.status !== 'ok' ? STATUS[info.status] : STATUS.empty;
    view.appendChild(panel(st.icon, st.title, st.text));
    setView(view, info.name);
  }
  function showForum(info) {
    current = { view: 'forum', ch: info.id, page: 0, list: null };
    const view = el('div', 'view view-forum');
    view.appendChild(channelHeader(info, 0));
    if (info.status !== 'ok' && STATUS[info.status].partial) view.appendChild(el('p', 'banner', STATUS[info.status].partial));
    if (info.pages > 0) {
      const p = el('p', 'sr-note');
      const a = linkHash(hashCh(info.id, info.pages), '');
      a.textContent = 'View ' + num(info.count) + ' messages in this channel';
      p.appendChild(a);
      view.appendChild(p);
    }
    if (!info.threads.length) {
      const st = info.status !== 'ok' ? STATUS[info.status] : STATUS.empty;
      view.appendChild(panel(st.icon, info.status !== 'ok' ? st.title : 'No posts', info.status !== 'ok' ? st.text : 'This forum has no archived posts.'));
    } else {
      const ul = el('ul', 'forum-posts');
      const postCard = (t) => {
        const li = el('li');
        const a = linkHash(defaultHash(t), 'forum-post');
        const title = el('div', 'forum-post-title');
        title.appendChild(nameSpan(t.name, ''));
        if (t.archived) title.appendChild(badge('archived', 'badge-arch', 'Archived post'));
        if (t.status !== 'ok') title.appendChild(el('span', 'sb-status', STATUS[t.status].short));
        a.appendChild(title);
        if (t.tags.length) {
          const tags = el('div', 'tags');
          for (const tag of t.tags) tags.appendChild(el('span', 'tag', tag));
          a.appendChild(tags);
        }
        const meta = el('div', 'forum-post-meta', num(t.count) + ' messages' + (t.last ? ' · last active ' + fmt(t.last, 'date') : ''));
        a.appendChild(meta);
        li.appendChild(a);
        return li;
      };
      // In batches: a forum can hold thousands of posts.
      let shown = 0;
      const more = el('button', 'btn sr-note forum-more');
      attr(more, 'type', 'button');
      const showMore = () => {
        const end = Math.min(info.threads.length, shown + THREAD_BATCH);
        while (shown < end) ul.appendChild(postCard(info.threads[shown++]));
        more.textContent = 'Show ' + num(info.threads.length - shown) + ' more posts';
        more.hidden = shown >= info.threads.length;
      };
      more.addEventListener('click', showMore);
      showMore();
      view.append(ul, more);
    }
    setView(view, info.name);
  }
  function chunkErrorPanel(err, info, page) {
    const kind = err && err.kind ? err.kind : 'corrupt';
    const path = 'data/c/' + info.id + '/' + page + '.js';
    const texts = {
      missing: 'File ' + path + ' could not be found. Check that you extracted all files from the ZIP.',
      corrupt: 'File ' + path + ' is damaged or belongs to a different archive.',
      timeout: 'Timed out while loading ' + path + '.',
      blocked: 'The browser blocked ' + path + '.',
      invalid: 'Invalid page address.',
    };
    const p = panel('alert', 'Could not load this part of the archive', texts[kind] || texts.corrupt);
    p.classList.add('chunk-error');
    const actions = el('div', 'panel-actions');
    const retry = el('button', 'btn', 'Try again');
    attr(retry, 'type', 'button');
    retry.addEventListener('click', () => route());
    actions.appendChild(retry);
    p.appendChild(actions);
    return p;
  }

  // Keep a scroll position (bottom of the page, or a message centred) while late images / videos change the layout.
  // Stops for good as soon as the position is no longer the one we set: the reader (or scroll anchoring) moved it.
  function holdScroll(apply, token) {
    const main = ui.main;
    apply();
    let last = main.scrollTop;
    let stop = false;
    const again = () => {
      if (stop || token !== navToken) return;
      if (Math.abs(main.scrollTop - last) > 2) {
        stop = true;
        return;
      }
      apply();
      last = main.scrollTop;
    };
    main.addEventListener('load', again, true);
    main.addEventListener('loadedmetadata', again, true);
    setTimeout(again, 120);
    setTimeout(() => {
      stop = true;
      main.removeEventListener('load', again, true);
      main.removeEventListener('loadedmetadata', again, true);
    }, 2500);
  }
  function centerIn(container, node) {
    const c = container.getBoundingClientRect();
    const r = node.getBoundingClientRect();
    container.scrollTop += r.top - c.top - Math.max(0, (c.height - r.height) / 2);
  }
  function markMatches(root, q) {
    if (!q) return;
    const walker = D.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
    for (const t of nodes) {
      const s = t.nodeValue;
      if (!s || s.toLowerCase().indexOf(q) === -1) continue;
      const frag = D.createDocumentFragment();
      highlightInto(frag, s, q, 'hit');
      t.parentNode.replaceChild(frag, t);
    }
  }
  function focusMessage(node, mark, token) {
    for (const old of ui.main.querySelectorAll('.msg--target')) old.classList.remove('msg--target');
    node.classList.add('msg--target');
    if (mark) markMatches(node, mark);
    attr(node, 'tabindex', '-1');
    holdScroll(() => centerIn(ui.main, node), token);
    try {
      node.focus({ preventScroll: true });
    } catch (e) {
      /* old browser */
    }
  }

  async function showChannel(id, page, msgId, token) {
    const info = CH.get(id);
    closeDrawer(false);
    hideToast();
    const mark = pendingMark;
    pendingMark = '';
    const intent = scrollIntent;
    scrollIntent = '';
    if (!info) return showNotFound(id);
    setActive(info);
    if (isForumLike(info) && (!page || info.pages === 0)) return showForum(info);
    if (info.pages === 0) return showStatus(info);
    let p = page || info.pages;
    if (p > info.pages) p = info.pages;
    const wantMsg = isId(msgId) ? msgId : '';
    const canonical = hashCh(id, p, wantMsg);
    if (canonical !== location.hash) replaceHash(canonical);

    // Same page already on screen: only move to the message.
    if (wantMsg && current.view === 'channel' && current.ch === id && current.page === p && current.list && current.list.isConnected) {
      const node = D.getElementById('m-' + wantMsg);
      if (node && current.list.contains(node)) return focusMessage(node, mark, token);
      return locateMessage(info, wantMsg, p, token, mark);
    }

    const view = el('div', 'view view-channel');
    view.appendChild(channelHeader(info, p));
    if (info.status !== 'ok' && STATUS[info.status].partial) view.appendChild(el('p', 'banner', STATUS[info.status].partial));
    const list = el('div', 'msgs');
    attr(list, 'data-ch', id);
    attr(list, 'aria-busy', 'true');
    attr(list, 'aria-label', 'Messages');
    list.appendChild(el('p', 'loading', 'Loading messages…'));
    view.appendChild(list);
    view.appendChild(pager(info, p, 'bottom'));
    current = { view: 'channel', ch: id, page: 0, list };
    setView(view, info.name);
    const t0 = performance.now();
    let msgs;
    try {
      msgs = await loadChunk(id, p);
    } catch (err) {
      if (token !== navToken) return undefined;
      list.textContent = '';
      list.appendChild(chunkErrorPanel(err, info, p));
      attr(list, 'aria-busy', 'false');
      attr(list, 'data-state', 'error');
      return undefined;
    }
    if (token !== navToken) return undefined;
    renderMessages(list, msgs, info);
    attr(list, 'data-page', p);
    attr(list, 'data-render-ms', Math.round(performance.now() - t0));
    attr(list, 'data-state', 'ready');
    attr(list, 'aria-busy', 'false');
    current.page = p;
    if (wantMsg) {
      const node = D.getElementById('m-' + wantMsg);
      if (node && list.contains(node)) focusMessage(node, mark, token);
      else locateMessage(info, wantMsg, p, token, mark);
      return undefined;
    }
    const where = intent || (p === info.pages ? 'bottom' : 'top');
    holdScroll(() => {
      ui.main.scrollTop = where === 'bottom' ? ui.main.scrollHeight : 0;
    }, token);
    return undefined;
  }
  async function locateMessage(info, msgId, notOnPage, token, mark) {
    toast('Looking for the message…', true);
    const p = await findPage(info, msgId, () => token !== navToken);
    if (token !== navToken) return;
    if (p && p !== notOnPage) {
      pendingMark = mark;
      replaceHash(hashCh(info.id, p, msgId));
      route();
    } else {
      toast('That message is missing from the archive.');
    }
  }
  async function jumpTo(ch, msgId) {
    const info = CH.get(ch);
    if (!info || !isId(msgId)) return;
    if (current.view === 'channel' && current.ch === ch && current.page) {
      const node = D.getElementById('m-' + msgId);
      if (node && current.list && current.list.contains(node)) {
        go(hashCh(ch, current.page, msgId));
        return;
      }
    }
    if (!info.pages) {
      toast('That message is missing from the archive.');
      return;
    }
    const token = navToken;
    toast('Looking for the message…', true);
    const p = await findPage(info, msgId, () => token !== navToken);
    if (token !== navToken) return;
    if (p) go(hashCh(ch, p, msgId));
    else toast('That message is missing from the archive.');
  }

  // ---------------------------------------------------------------------------------------------- search
  const S = { run: 0, q: '', lq: '', running: false, cancelled: false, done: false, scanned: 0, total: 0, failed: 0, results: [], truncated: false, view: null };

  function lowerMap(s) {
    let out = '';
    const map = [];
    for (let i = 0; i < s.length; ) {
      const cp = s.codePointAt(i);
      const ch = String.fromCodePoint(cp);
      const lc = ch.toLowerCase();
      for (let k = 0; k < lc.length; k++) map.push(i);
      out += lc;
      i += ch.length;
    }
    map.push(s.length);
    return { out, map };
  }
  function highlightInto(parent, s, q, cls) {
    const { out, map } = lowerMap(s);
    let last = 0;
    let idx = q ? out.indexOf(q) : -1;
    while (idx !== -1) {
      const a = map[idx];
      let b = map[Math.min(idx + q.length, map.length - 1)];
      // The match ends inside one character whose lower case is longer (e.g. Turkish dotted I): take that character.
      if (b <= a) b = a + (s.codePointAt(a) > 0xffff ? 2 : 1);
      if (a < last) {
        idx = out.indexOf(q, idx + q.length);
        continue;
      }
      if (a > last) parent.appendChild(txt(s.slice(last, a)));
      parent.appendChild(el('mark', cls || '', s.slice(a, b)));
      last = b;
      idx = out.indexOf(q, idx + q.length);
    }
    if (last < s.length) parent.appendChild(txt(s.slice(last)));
  }
  function snippet(text, q) {
    const flat = text.replace(/\s+/g, ' ').trim();
    const frag = D.createDocumentFragment();
    if (!flat) {
      frag.appendChild(el('span', 'muted', '(no text)'));
      return frag;
    }
    // Find the match with the native lower-casing (fast). The per-character map is only needed when lower-casing
    // changes the length (a few Unicode letters), so long messages are not mapped character by character.
    const lowered = flat.toLowerCase();
    let at = -1;
    if (lowered.length === flat.length) at = lowered.indexOf(q);
    else {
      const { out, map } = lowerMap(flat);
      const idx = out.indexOf(q);
      at = idx === -1 ? -1 : map[idx];
    }
    if (at === -1) {
      frag.appendChild(txt(flat.length > 180 ? flat.slice(0, 180) + '…' : flat));
      return frag;
    }
    let start = Math.max(0, at - 70);
    let end = Math.min(flat.length, at + q.length + 130);
    if (start > 0 && /[\uDC00-\uDFFF]/.test(flat.charAt(start))) start--;
    if (end < flat.length && /[\uDC00-\uDFFF]/.test(flat.charAt(end))) end++;
    if (start > 0) frag.appendChild(txt('…'));
    highlightInto(frag, flat.slice(start, end), q, '');
    if (end < flat.length) frag.appendChild(txt('…'));
    return frag;
  }
  function embedText(raw) {
    const e = obj(raw);
    if (!e) return '';
    const parts = [str(e.ti), str(e.de)];
    const au = obj(e.au);
    if (au) parts.push(str(au.n));
    for (const f of arr(e.fi)) {
      const fx = obj(f);
      if (fx) parts.push(str(fx.n), str(fx.v));
    }
    const fo = obj(e.fo);
    if (fo) parts.push(str(fo.t));
    const pr = obj(e.pr);
    if (pr) parts.push(str(pr.n));
    return parts.filter(Boolean).join(' · ');
  }
  function matchMessage(m, q) {
    const c = str(m.c);
    if (c && c.toLowerCase().indexOf(q) !== -1) return c;
    const sys = str(m.sys);
    if (sys && sys.toLowerCase().indexOf(q) !== -1) return sys;
    for (const e of arr(m.em)) {
      const t = embedText(e);
      if (t && t.toLowerCase().indexOf(q) !== -1) return t;
    }
    for (const raw of arr(m.fw)) {
      const f = obj(raw);
      if (!f) continue;
      const parts = [str(f.c)];
      for (const e of arr(f.em)) parts.push(embedText(e));
      for (const a of arr(f.at)) parts.push(obj(a) ? str(obj(a).n) : '');
      const t = parts.filter(Boolean).join(' · ');
      if (t && t.toLowerCase().indexOf(q) !== -1) return t;
    }
    for (const raw of arr(m.at)) {
      const n = obj(raw) ? str(obj(raw).n) : '';
      if (n && n.toLowerCase().indexOf(q) !== -1) return n;
    }
    for (const raw of arr(m.st)) {
      const n = obj(raw) ? str(obj(raw).n) : '';
      if (n && n.toLowerCase().indexOf(q) !== -1) return n;
    }
    const poll = obj(m.poll);
    if (poll) {
      const t = [str(poll.q)].concat(arr(poll.ans).map((a) => (obj(a) ? str(obj(a).t) : ''))).filter(Boolean).join(' · ');
      if (t && t.toLowerCase().indexOf(q) !== -1) return t;
    }
    const u = user(m.a);
    const names = [userName(m.a, m.an), u ? str(u.u) : ''];
    for (const n of names) if (n && n.toLowerCase().indexOf(q) !== -1) return c || sys || '';
    return null;
  }
  function startSearch(q) {
    S.run++;
    const run = S.run;
    Object.assign(S, { q, lq: q.toLowerCase(), running: true, cancelled: false, done: false, scanned: 0, failed: 0, results: [], truncated: false });
    const targets = ORDER.filter((i) => i.pages > 0);
    S.total = targets.reduce((s, i) => s + i.pages, 0);
    (async () => {
      outer: for (const info of targets) {
        for (let p = 1; p <= info.pages; p++) {
          if (run !== S.run || S.cancelled) break outer;
          let msgs = null;
          try {
            msgs = await loadChunk(info.id, p, false);
          } catch (e) {
            S.failed++;
          }
          if (run !== S.run) return;
          if (msgs) {
            for (const raw of msgs) {
              const m = obj(raw);
              if (!m) continue;
              const hit = matchMessage(m, S.lq);
              if (hit === null) continue;
              const r = { info, page: p, id: isId(m.id) ? m.id : '', ts: toDate(m.ts), author: userName(m.a, m.an), text: hit };
              S.results.push(r);
              addResult(r);
              if (S.results.length >= MAX_RESULTS) {
                S.truncated = true;
                break;
              }
            }
          }
          S.scanned++;
          updateSearchStatus();
          if (S.truncated) break outer;
        }
      }
      if (run !== S.run) return;
      S.running = false;
      S.done = !S.cancelled;
      updateSearchStatus();
    })();
  }
  function showSearch(q) {
    current = { view: 'search', ch: '', page: 0, list: null };
    closeDrawer(false);
    hideToast();
    setActive(null);
    ui.searchInput.value = q;
    const view = el('div', 'view view-search');
    const head = el('header', 'ch-head');
    const h = el('h1', 'ch-title');
    h.append(icon('search'), txt('Search'));
    head.appendChild(h);
    const f = searchField('q2', 'Search the archive…', q);
    f.form.classList.add('sr-form');
    head.appendChild(f.form);
    const status = el('div', 'sr-status');
    attr(status, 'aria-live', 'polite');
    const statusText = el('span', 'sr-status-text');
    const prog = el('progress', 'sr-progress');
    const cancel = el('button', 'btn sr-cancel', 'Cancel');
    attr(cancel, 'type', 'button');
    cancel.addEventListener('click', () => {
      if (S.running) {
        S.cancelled = true;
        S.running = false;
        updateSearchStatus();
      }
    });
    status.append(statusText, prog, cancel);
    head.appendChild(status);
    view.appendChild(head);
    const results = el('div', 'sr-results');
    view.appendChild(results);
    S.view = { results, statusText, prog, cancel, groups: new Map() };
    setView(view, 'Search');
    if (!q) {
      statusText.textContent = 'Enter a search term and press Enter.';
      prog.hidden = true;
      cancel.hidden = true;
      return;
    }
    if (S.q === q && S.run && (S.running || S.done || S.cancelled)) {
      for (const r of S.results) addResult(r);
      updateSearchStatus();
    } else {
      startSearch(q);
      updateSearchStatus();
    }
  }
  function addResult(r) {
    const v = S.view;
    if (!v || !v.results.isConnected) return;
    let g = v.groups.get(r.info.id);
    if (!g) {
      const sec = el('section', 'sr-group');
      const title = el('h2', 'sr-group-title');
      title.appendChild(icon(chIcon(r.info)));
      const path = chPath(r.info);
      if (path) {
        const p = el('span', 'sr-path', path + ' ›');
        attr(p, 'dir', 'auto');
        title.appendChild(p);
      }
      title.appendChild(nameSpan(r.info.name, 'sr-ch-name'));
      const count = el('span', 'count', '');
      title.appendChild(count);
      const list = el('ol', 'sr-list');
      sec.append(title, list);
      v.results.appendChild(sec);
      g = { list, count, n: 0 };
      v.groups.set(r.info.id, g);
    }
    g.n++;
    g.count.textContent = '(' + num(g.n) + ')';
    const li = el('li');
    const a = r.id ? linkHash(hashCh(r.info.id, r.page, r.id), 'sr-item') : linkHash(hashCh(r.info.id, r.page), 'sr-item');
    const meta = el('span', 'sr-meta');
    highlightInto(meta, r.author, S.lq, '');
    if (r.ts) meta.appendChild(txt(' · ' + fmt(r.ts, 'short')));
    meta.appendChild(txt(' · page ' + num(r.page)));
    const snip = el('span', 'sr-snippet');
    snip.appendChild(snippet(r.text, S.lq));
    attr(snip, 'dir', 'auto');
    a.append(meta, snip);
    li.appendChild(a);
    g.list.appendChild(li);
  }
  function updateSearchStatus() {
    const v = S.view;
    if (!v || !v.results.isConnected) return;
    const found = num(S.results.length) + ' results';
    let text;
    if (S.running) text = 'Scanning ' + num(S.scanned) + ' / ' + num(S.total) + ' chunks… · ' + found;
    else if (S.cancelled) text = 'Cancelled: ' + num(S.scanned) + ' / ' + num(S.total) + ' chunks scanned · ' + found;
    else text = 'Done: ' + num(S.scanned) + ' / ' + num(S.total) + ' chunks scanned · ' + found;
    if (S.truncated) text += ' (showing the first ' + num(MAX_RESULTS) + ' results. Narrow your search for more specific matches.)';
    if (S.failed) text += ' · ' + num(S.failed) + (S.failed === 1 ? ' chunk' : ' chunks') + ' failed to load';
    v.statusText.textContent = text;
    attr(v.prog, 'max', Math.max(1, S.total));
    attr(v.prog, 'value', S.scanned);
    v.prog.hidden = !S.running;
    v.cancel.hidden = !S.running;
    attr(v.results, 'data-state', S.running ? 'running' : S.cancelled ? 'cancelled' : 'done');
    if (!S.running && !S.results.length && !v.results.querySelector('.sr-empty')) {
      v.results.appendChild(el('p', 'sr-note sr-empty', 'No matching messages.'));
    }
  }

  // ---------------------------------------------------------------------------------------------- router
  function replaceHash(hash) {
    try {
      history.replaceState(null, '', hash);
    } catch (e) {
      /* file:// edge cases: the visible hash stays as typed */
    }
  }
  function go(hash, intent) {
    if (!HASH_RE.test(hash)) return;
    scrollIntent = intent || '';
    if (location.hash === hash) route();
    else location.hash = hash;
  }
  function route() {
    const token = ++navToken;
    const h = location.hash || '';
    let m = /^#\/c\/([0-9]{1,25})(?:\/([0-9]{1,9}))?(?:\/([0-9]{1,25}))?\/?$/.exec(h);
    if (m) {
      showChannel(m[1], m[2] ? parseInt(m[2], 10) : 0, m[3] || '', token);
      return;
    }
    m = /^#\/s\/(.*)$/.exec(h);
    if (m) {
      let q = '';
      try {
        q = decodeURIComponent(m[1]);
      } catch (e) {
        q = '';
      }
      showSearch(q.trim());
      return;
    }
    showHome();
  }

  // ---------------------------------------------------------------------------------------------- events
  function revealSpoiler(sp) {
    sp.classList.add('revealed');
    sp.removeAttribute('role');
    sp.removeAttribute('tabindex');
    sp.removeAttribute('aria-label');
    sp.removeAttribute('aria-expanded');
    for (const inner of sp.querySelectorAll('.spoiler-text')) inner.inert = false;
  }
  function wireEvents() {
    W.addEventListener('hashchange', route);
    ui.menuBtn.addEventListener('click', () => (ui.app.classList.contains('drawer-open') ? closeDrawer(true) : openDrawer()));
    ui.closeBtn.addEventListener('click', () => closeDrawer(true));
    ui.backdrop.addEventListener('click', () => closeDrawer(true));
    ui.themeBtn.addEventListener('click', toggleTheme);
    let ft = 0;
    ui.filterInput.addEventListener('input', () => {
      clearTimeout(ft);
      ft = setTimeout(() => applyFilter(ui.filterInput.value), 120);
    });
    ui.side.addEventListener('click', (e) => {
      const a = e.target instanceof Element ? e.target.closest('a.sb-item') : null;
      if (a && isDrawerMode()) closeDrawer(false);
    });
    ui.main.addEventListener('click', (e) => {
      const t = e.target instanceof Element ? e.target : null;
      if (!t) return;
      const sp = t.closest('.spoiler:not(.revealed)');
      if (sp) {
        e.preventDefault();
        revealSpoiler(sp);
        return;
      }
      const cover = t.closest('.spoiler-cover');
      if (cover) {
        const box = cover.closest('.spoiler-box');
        if (box) {
          box.classList.remove('is-spoiler');
          for (const inner of box.querySelectorAll('.spoiler-inner')) inner.inert = false;
        }
        cover.remove();
        return;
      }
      const rj = t.closest('.reply-jump');
      if (rj) {
        jumpTo(rj.getAttribute('data-ch') || '', rj.getAttribute('data-id') || '');
        return;
      }
      if (t.closest('a.sr-item')) pendingMark = S.lq;
    });
    ui.main.addEventListener('keydown', (e) => {
      const t = e.target instanceof Element ? e.target : null;
      if (t && (e.key === 'Enter' || e.key === ' ') && t.classList.contains('spoiler') && !t.classList.contains('revealed')) {
        e.preventDefault();
        revealSpoiler(t);
      }
    });
    D.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && ui.app.classList.contains('drawer-open')) {
        closeDrawer(true);
        return;
      }
      const t = e.target;
      const typing = t instanceof Element && (t.closest('input, textarea, select') || t.isContentEditable);
      if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (isDrawerMode()) openDrawer();
        ui.searchInput.focus();
      }
    });
    try {
      W.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(D.documentElement.getAttribute('data-theme')));
    } catch (e) {
      /* old browser */
    }
  }

  // ---------------------------------------------------------------------------------------------- boot
  function fatal(message) {
    const fb = D.getElementById('boot-fallback');
    const msg = D.getElementById('boot-msg');
    if (msg) msg.textContent = message;
    if (fb) {
      fb.classList.add('boot-now');
      attr(fb, 'role', 'alert');
    }
  }
  function boot() {
    applyTheme(storedTheme());
    if (!MAN) {
      fatal(
        'Archive data is missing (data/manifest.js). Extract the entire ZIP, then open index.html from the extracted folder.',
      );
      return;
    }
    try {
      indexArchive();
      buildShell();
      applyTheme(storedTheme());
      buildTree();
      wireEvents();
      const fb = D.getElementById('boot-fallback');
      if (fb) fb.remove();
      route();
    } catch (e) {
      fatal('Could not load this archive: ' + (e && e.message ? e.message : String(e)));
      throw e;
    }
  }
  if (D.readyState === 'loading') D.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
