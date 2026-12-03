#!/usr/bin/env node
/**
 * make-sample-archive.mjs: writes a complete sample export archive (format "discord-solo-archive/1", see
 * src/export/FORMAT.md) from synthetic data, for developing and testing the offline viewer.
 *
 *   node scripts/make-sample-archive.mjs <outDir>
 *
 * <outDir> must not exist yet or be empty. Open <outDir>/index.html straight from disk afterwards (no server).
 * Node built-ins only. Deterministic: the same ids, files and sha256 names on every run.
 *
 * Contents: 2 guilds (one lost) with categories, text / announcement / voice / stage / forum / media channels, a
 * forum with 12 posts (some archived), a text channel with threads (one thread of 620 messages = 2 pages, holding
 * SEARCH_TOKEN on page 1), a channel of 1,234 messages (3 pages of 500), no_access / empty / error / skipped
 * channels, 2 DMs + a group DM, users incl. a bot and XSS-named users, every message variant of FORMAT.md, and XSS
 * payloads everywhere text can go. Media are real files (PNG via zlib, an animated GIF, SVG, WebM, WAV, PDF, TXT,
 * HTML) named media/<aa>/<sha256>.<ext> by their real sha256.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const VIEWER_DIR = path.resolve(HERE, '..', 'src', 'export', 'viewer');
export const PAGE_SIZE = 500;

export const XSS = {
  script: '<script>window.__xss=1</script>',
  img: '<img src=x onerror="window.__xss=1">',
  svg: '"><svg onload=window.__xss=1>',
  js: 'javascript:window.__xss=1',
};
export const XSS_USER_NAME = '<img src=x onerror=window.__xss=1>';
export const SEARCH_TOKEN = 'ZEBRA-QUOKKA-4417';

export const ID = {
  account: '310000000000000001',
  budi: '310000000000000002',
  siti: '310000000000000003',
  xssUser: '310000000000000004',
  bot: '310000000000000005',
  scripty: '310000000000000006',
  ahmad: '310000000000000007',
  rina: '310000000000000008',
  ghostWithName: '310000000000000098',
  ghostNoName: '310000000000000099',
  guildA: '410000000000000001',
  guildB: '410000000000000002',
  catInfo: '420000000000000001',
  catGeneral: '420000000000000002',
  catForum: '420000000000000003',
  catVoice: '420000000000000004',
  catOld: '420000000000000005',
  chRules: '430000000000000001',
  chAnnounce: '430000000000000002',
  chXss: '430000000000000003',
  chGeneral: '430000000000000004',
  chDiscussion: '430000000000000005',
  chVariants: '430000000000000006',
  chNoAccess: '430000000000000007',
  chEmpty: '430000000000000008',
  chError: '430000000000000009',
  chSkipped: '430000000000000010',
  chForum: '430000000000000011',
  chMedia: '430000000000000012',
  chVoice: '430000000000000013',
  chStage: '430000000000000014',
  chOldTalk: '430000000000000015',
  chOldXss: '430000000000000016',
  thLong: '440000000000000001',
  thOld: '440000000000000002',
  thXss: '440000000000000003',
  thAnnounce: '440000000000000004',
  thMediaPost: '440000000000000005',
  forumPostBase: 450000000000000000n,
  dmBudi: '460000000000000001',
  dmXss: '460000000000000002',
  gdm: '460000000000000003',
  emojiSmelter: '470000000000000001',
  emojiDance: '470000000000000002',
  emojiParty: '470000000000000003',
  role: '480000000000000001',
  missingMsg: '499999999999999999',
};
export const forumPostId = (i) => String(ID.forumPostBase + BigInt(i));

// ---------------------------------------------------------------------------------------------- media encoders
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** RGBA PNG, pixel(x, y) -> [r, g, b, a]. */
export function makePng(w, h, pixel) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = pixel(x, y);
      const o = row + 1 + x * 4;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      raw[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}
const mix = (a, b, t) => Math.round(a + (b - a) * t);
function gradientPng(w, h, c1, c2, grid) {
  return makePng(w, h, (x, y) => {
    const t = (x / w + y / h) / 2;
    const on = grid && (x % grid === 0 || y % grid === 0);
    return on ? [255, 255, 255, 140] : [mix(c1[0], c2[0], t), mix(c1[1], c2[1], t), mix(c1[2], c2[2], t), 255];
  });
}
function discPng(size, fill, ring) {
  const r = size / 2;
  return makePng(size, size, (x, y) => {
    const d = Math.hypot(x + 0.5 - r, y + 0.5 - r);
    if (d > r) return [0, 0, 0, 0];
    if (d > r * 0.82) return [...ring, 255];
    const eye = (Math.hypot(x - r * 0.65, y - r * 0.75) < r * 0.12 || Math.hypot(x - r * 1.35, y - r * 0.75) < r * 0.12);
    const mouth = y > r * 1.2 && y < r * 1.35 && Math.abs(x - r) < r * 0.45;
    return eye || mouth ? [40, 30, 20, 255] : [...fill, 255];
  });
}
/** Animated GIF89a (2 frames, 4-colour palette). LZW is written "uncompressed": a CLEAR code every 2 pixels keeps
 * every code 3 bits wide, which any decoder accepts. */
export function makeGif(w, h, frames, palette) {
  const parts = [Buffer.from('GIF89a', 'ascii')];
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(w, 0);
  lsd.writeUInt16LE(h, 2);
  lsd[4] = 0x91; // global colour table, colour resolution 2 bits, 4 entries
  parts.push(lsd, Buffer.from(palette.flat()));
  parts.push(Buffer.from([0x21, 0xff, 0x0b]), Buffer.from('NETSCAPE2.0', 'ascii'), Buffer.from([0x03, 0x01, 0x00, 0x00, 0x00]));
  for (const pixels of frames) {
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x04, 50, 0, 0, 0])); // 0.5 s per frame
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(w, 5);
    desc.writeUInt16LE(h, 7);
    parts.push(desc, Buffer.from([0x02]));
    const codes = [4];
    pixels.forEach((p, i) => {
      codes.push(p);
      if (i % 2 === 1 && i !== pixels.length - 1) codes.push(4);
    });
    codes.push(5);
    const bytes = [];
    let acc = 0;
    let bits = 0;
    for (const c of codes) {
      acc |= c << bits;
      bits += 3;
      while (bits >= 8) {
        bytes.push(acc & 0xff);
        acc >>= 8;
        bits -= 8;
      }
    }
    if (bits) bytes.push(acc & 0xff);
    for (let i = 0; i < bytes.length; i += 255) {
      const block = bytes.slice(i, i + 255);
      parts.push(Buffer.from([block.length]), Buffer.from(block));
    }
    parts.push(Buffer.from([0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}
export function makePdf(text) {
  const safe = text.replace(/[()\\]/g, (c) => '\\' + c);
  const stream = `BT /F1 18 Tf 24 70 Td (${safe}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
export function makeWav(seconds, freq) {
  const rate = 8000;
  const n = Math.round(rate * seconds);
  const buf = Buffer.alloc(44 + n);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n, 40);
  for (let i = 0; i < n; i++) buf[44 + i] = 128 + Math.round(90 * Math.sin((2 * Math.PI * freq * i) / rate));
  return buf;
}
// A 1-second 32x24 VP8 WebM (made once with ffmpeg's testsrc; stored here so this script needs nothing but Node).
const TINY_WEBM_B64 =
  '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';

function mediaStore(root) {
  const written = new Map();
  return {
    add(buf, ext) {
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      const rel = `media/${sha.slice(0, 2)}/${sha}.${ext}`;
      if (!written.has(rel)) {
        fs.mkdirSync(path.join(root, 'media', sha.slice(0, 2)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), buf);
        written.set(rel, buf.length);
      }
      return rel;
    },
    size: (rel) => written.get(rel),
    get count() {
      return written.size;
    },
  };
}

// ---------------------------------------------------------------------------------------------- message helpers
const DISCORD_EPOCH = 1420070400000n;
let snowSeq = 0;
function snowAt(ms) {
  snowSeq = (snowSeq + 1) % 4096;
  return String(((BigInt(ms) - DISCORD_EPOCH) << 22n) | BigInt(snowSeq));
}
const iso = (ms) => new Date(ms).toISOString();
const MIN = 60 * 1000;

/** A channel's message list builder with a moving clock. */
function timeline(startIso) {
  let t = Date.parse(startIso);
  const list = [];
  return {
    list,
    add(fields, gapMin = 3) {
      t += gapMin * MIN;
      const m = { id: snowAt(t), ts: iso(t), ...fields };
      if (m.ty === undefined) m.ty = 0;
      list.push(m);
      return m;
    },
    now: () => t,
  };
}

// ---------------------------------------------------------------------------------------------- the archive
export function makeSampleArchive(outDir) {
  snowSeq = 0;
  const root = path.resolve(outDir);
  if (fs.existsSync(root) && fs.readdirSync(root).length) throw new Error(`refusing to write into a non-empty folder: ${root}`);
  fs.mkdirSync(root, { recursive: true });
  const media = mediaStore(root);

  // ---- media files
  const avatar = (c1, c2) => media.add(gradientPng(64, 64, c1, c2, 0), 'png');
  const av = {
    account: avatar([88, 101, 242], [235, 69, 158]),
    budi: avatar([59, 140, 74], [250, 200, 60]),
    bot: avatar([30, 30, 60], [88, 101, 242]),
    ahmad: avatar([168, 50, 97], [255, 170, 120]),
  };
  const guildIconA = media.add(gradientPng(96, 96, [255, 120, 40], [120, 40, 200], 24), 'png');
  const emojiSmelter = media.add(discPng(48, [250, 200, 60], [200, 120, 20]), 'png');
  const emojiParty = media.add(discPng(48, [120, 220, 140], [40, 140, 70]), 'png');
  const sticker = media.add(discPng(160, [88, 101, 242], [235, 69, 158]), 'png');
  const embedImg = media.add(gradientPng(400, 200, [20, 120, 200], [250, 220, 90], 40), 'png');
  const photo = media.add(gradientPng(640, 360, [255, 140, 60], [60, 40, 160], 64), 'png');
  const fwPhoto = media.add(gradientPng(240, 160, [40, 160, 120], [20, 40, 80], 0), 'png');
  const spoilerImg = media.add(gradientPng(320, 200, [220, 40, 60], [250, 220, 90], 20), 'png');
  const xssNamedImg = media.add(gradientPng(64, 64, [10, 10, 10], [200, 200, 200], 8), 'png');
  const dmPhoto = media.add(gradientPng(300, 300, [90, 200, 250], [20, 60, 120], 30), 'png');
  const galleryImg = media.add(gradientPng(480, 270, [250, 250, 250], [30, 30, 30], 48), 'png');
  const checker = (a, b) => Array.from({ length: 48 * 48 }, (_, i) => ((((i % 48) >> 3) + ((i / 48) >> 3)) % 2 ? a : b));
  const gif = media.add(makeGif(48, 48, [checker(1, 2), checker(2, 3)], [[0, 0, 0], [88, 101, 242], [250, 200, 60], [235, 69, 158]]), 'gif');
  const svg = media.add(
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60" viewBox="0 0 120 60" onload="window.__xss=1">' +
        '<script>window.__xss=1</script><rect width="120" height="60" rx="8" fill="#5865f2"/>' +
        '<text x="14" y="38" font-family="sans-serif" font-size="20" fill="#fff">SVG</text></svg>',
    ),
    'svg',
  );
  const webm = media.add(Buffer.from(TINY_WEBM_B64, 'base64'), 'webm');
  const wav = media.add(makeWav(0.6, 440), 'wav');
  const pdf = media.add(makePdf('Sample PDF from a Discord Solo archive'), 'pdf');
  const txtFile = media.add(Buffer.from('Hello! This sample text file is from a Discord Solo archive.\nSecond line.\n'), 'txt');
  const htmlFile = media.add(Buffer.from('<!doctype html><title>x</title><script>window.__xss=1</script><p>unsafe page</p>\n'), 'html');

  const att = (rel, n, ct, extra = {}) => ({ n, ct, sz: media.size(rel), p: rel, ...extra });

  // ---- users
  const users = {
    [ID.account]: { n: 'Solo Tester', u: 'solo', a: av.account },
    [ID.budi]: { n: 'Budi Santoso', u: 'budi', a: av.budi },
    [ID.siti]: { n: 'Siti', u: 'siti', a: null },
    [ID.xssUser]: { n: XSS_USER_NAME, u: XSS.svg, a: null },
    [ID.bot]: { n: 'Helper Bot', u: 'helperbot', a: av.bot, b: true },
    [ID.scripty]: { n: XSS.script, u: 'scripty', a: null },
    [ID.ahmad]: { n: 'أحمد', u: 'ahmad', a: av.ahmad },
    [ID.rina]: { n: 'Rina', u: 'rina', a: null },
  };

  const messages = new Map(); // channelId -> messages (oldest first)

  // ---- #general: 1,234 messages (3 pages)
  {
    const tl = timeline('2026-09-01T02:00:00.000Z');
    const authors = [ID.budi, ID.siti, ID.account, ID.ahmad];
    for (let i = 1; i <= 1234; i++) {
      let c = `Message number ${i} in #general`;
      if (i === 1) c = 'Message number 1 in #general (earliest message)';
      if (i === 1234) c = 'Message number 1234 in #general (latest message)';
      if (i % 97 === 0) c += ' with a **bold note**';
      tl.add({ a: authors[i % authors.length], c }, 53);
    }
    const target = tl.list[10];
    Object.assign(tl.list[1100], {
      ty: 19,
      c: 'Replying to an old message on the first page.',
      ref: { id: target.id, ch: ID.chGeneral, a: target.a, c: target.c.slice(0, 200) },
    });
    // A reply to an id that was never archived (between two real ids on page 1): the viewer must say so after a
    // binary search, without loading every page.
    Object.assign(tl.list[1150], {
      ty: 19,
      c: 'Replying to a message that was outside the export.',
      ref: { id: String(BigInt(tl.list[50].id) + 1n), ch: ID.chGeneral, a: ID.siti, c: 'missing message' },
    });
    messages.set(ID.chGeneral, tl.list);
  }

  // ---- #message-variants: every message variant
  const variant = {};
  {
    const tl = timeline('2026-11-10T07:00:00.000Z');
    const v = (key, fields, gap) => {
      const m = tl.add(fields, gap);
      if (key) variant[key] = m.id;
      return m;
    };
    v('first', { a: ID.siti, c: 'Good morning! This channel contains every message variant.' }, 1);
    v('group2', { a: ID.siti, c: 'Second consecutive message from Siti (grouped without an avatar).' }, 1);
    v('group3', { a: ID.siti, c: 'Third consecutive message from Siti.' }, 2);
    v('afterGap', { a: ID.siti, c: 'Message after a 10-minute gap, starting a new group.' }, 10);
    const md = v('markdown', {
      a: ID.budi,
      c: [
        '# Heading H1',
        '## Heading H2',
        '### Heading H3',
        '-# small subtext',
        '**bold** *italic* _also italic_ __underline__ ~~strike~~ ||secret spoiler|| `inline code` ***bold italic***',
        '> single line quote',
        '- first item',
        '- second item',
        '  - nested item',
        '* star item',
        '1. first number',
        '2. second number',
        'escape: \\*plain text\\* and snake_case_name stays plain',
      ].join('\n'),
    });
    v('code', { a: ID.budi, c: '```js\nconst x = 1 < 2 && "<b>plain HTML</b>";\nconsole.log(x); // ' + 'long line '.repeat(30) + '\n```' });
    v('quoteAll', { a: ID.budi, c: '>>> Multiline quote\nsecond line\nthird line **bold**' });
    v('links', {
      a: ID.account,
      c:
        'Visit [our site](https://example.com/studio) or https://example.org/path?q=1&x=2, no preview <https://example.net/no-embed>.\n' +
        `Jahat: [x](${XSS.js}) dan ${XSS.js} dan [y](  javascript:alert(1)) dan [z](JaVaScRiPt:window.__xss=1) dan [d](data:text/html,<script>window.__xss=1</script>)\n` +
        'URL panjang: https://example.com/' + 'a'.repeat(300),
    });
    v('mentions', {
      a: ID.budi,
      c: `Hello <@${ID.siti}> and <@!${ID.rina}>, see <#${ID.chGeneral}> and <#999999999999999999>, role <@&${ID.role}>, @everyone @here, also <@888888888888888888>.`,
      mn: [ID.siti, ID.rina],
    });
    v('emoji', { a: ID.siti, c: `Custom emoji <:smelter:${ID.emojiSmelter}> and animated emoji <a:dance:${ID.emojiDance}> without an image.`, emj: { [ID.emojiSmelter]: emojiSmelter } });
    v('jumbo', { a: ID.siti, c: `<:smelter:${ID.emojiSmelter}><:party:${ID.emojiParty}> 🎉`, emj: { [ID.emojiSmelter]: emojiSmelter, [ID.emojiParty]: emojiParty } });
    v('timestamps', {
      a: ID.budi,
      c: 'Meeting <t:1763712000:F> (<t:1763712000:R>), date <t:1763712000:d>, time <t:1763712000:t>, default <t:1763712000>, long date <t:1763712000:D>, seconds <t:1763712000:T>, short date and time <t:1763712000:f>.',
    });
    const longWord = 'x'.repeat(320);
    let long = `4,000-character message. ${longWord} `;
    while (long.length < 4000) long += 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. ';
    v('long', { a: ID.ahmad, c: long.slice(0, 4000) });
    v('rtl', { a: ID.ahmad, c: 'مرحبا بالعالم، هذه رسالة عربية تُكتب من اليمين إلى اليسار. שלום עולם.' });
    const zalgo = Array.from('Here comes Zalgo text')
      .map((ch, i) => ch + Array.from({ length: 12 }, (_, k) => String.fromCharCode(0x300 + ((i * 7 + k * 5) % 0x6f))).join(''))
      .join('');
    v('zalgo', { a: ID.scripty, c: zalgo });
    v('reply', { a: ID.siti, ty: 19, c: 'I agree with the Markdown above!', ref: { id: md.id, ch: ID.chVariants, a: ID.budi, c: md.c.slice(0, 200) } });
    v('replyMissing', { a: ID.budi, ty: 19, c: 'Replying to a deleted message.', ref: { id: ID.missingMsg, ch: ID.chVariants, missing: true } });

    // day 2
    v(
      'forward',
      {
        a: ID.account,
        fw: [
          {
            ts: '2026-11-09T12:00:00.000Z',
            c: 'Forwarded announcement: **release** tomorrow!',
            at: [att(fwPhoto, 'forwarded-photo.png', 'image/png', { w: 240, h: 160 })],
            em: [{ ty: 'rich', ti: 'Forwarded embed', u: 'https://example.com/forward', de: 'Forwarded embed description', co: 3066993 }],
            ch: ID.chGeneral,
          },
        ],
      },
      22 * 60,
    );
    v('embeds', {
      a: ID.bot,
      c: 'Today’s news summary',
      em: [
        {
          ty: 'rich',
          ti: 'Rich embed title',
          u: 'https://example.com/article',
          de: 'Description with **bold text** and a [link](https://example.org/link).',
          co: 5793266,
          au: { n: 'Penulis Embed', u: 'https://example.com/author' },
          fi: [
            { n: 'Price', v: 'IDR 10,000', il: true },
            { n: 'Stok', v: '12', il: true },
            { n: 'Lokasi', v: 'Jakarta', il: true },
            { n: 'Long note', v: 'Non-inline field with *Markdown*.', il: false },
          ],
          im: { p: embedImg, u: 'https://cdn.example.com/large-image.png' },
          th: { p: null, u: 'https://cdn.example.com/thumbnail-remote.png' },
          fo: { t: 'Footer embed' },
          pr: { n: 'Example News' },
          ts: '2026-11-11T08:00:00.000Z',
        },
        {
          ty: 'video',
          ti: 'Great video',
          u: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          co: 16711680,
          th: { u: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg' },
          vi: { u: 'https://www.youtube.com/embed/dQw4w9WgXcQ' },
          pr: { n: 'YouTube' },
        },
      ],
    });
    v('embedXss', {
      a: ID.bot,
      em: [
        {
          ty: 'rich',
          ti: XSS.script,
          u: XSS.js,
          de: `${XSS.img} ${XSS.svg} [click](${XSS.js})`,
          co: 16711680,
          au: { n: XSS.svg, u: XSS.js },
          fi: [{ n: XSS.script, v: XSS.img, il: true }],
          im: { p: null, u: XSS.js },
          th: { p: null, u: 'javascript:alert(1)' },
          fo: { t: XSS.script },
          pr: { n: XSS.img },
        },
      ],
    });
    v('embedImage', { a: ID.budi, c: 'https://example.com/image.png', em: [{ ty: 'image', u: 'https://example.com/image.png', th: { p: embedImg, u: 'https://example.com/image.png' } }] });
    v('images', {
      a: ID.siti,
      c: 'Image attachments:',
      at: [att(photo, 'office-photo.png', 'image/png', { w: 640, h: 360 }), att(gif, 'animation.gif', 'image/gif', { w: 48, h: 48 }), att(svg, 'logo.svg', 'image/svg+xml')],
    });
    v('media', { a: ID.siti, c: 'Video and audio:', at: [att(webm, 'clip.webm', 'video/webm', { w: 32, h: 24 }), att(wav, 'audio.wav', 'audio/wav')] });
    v('files', {
      a: ID.budi,
      c: 'Documents:',
      at: [att(pdf, 'report.pdf', 'application/pdf'), att(txtFile, 'notes.txt', 'text/plain'), att(htmlFile, 'page.html', 'text/html'), att(xssNamedImg, `${XSS.img}.png`, 'image/png', { w: 64, h: 64 })],
    });
    v('skipped', {
      a: ID.budi,
      c: 'Files that were not downloaded:',
      at: [
        { n: 'large-recording.mp4', ct: 'video/mp4', sz: 734003200, p: null, sk: 'too_large' },
        { n: 'failed.zip', ct: 'application/zip', sz: 1200, p: null, sk: 'failed' },
        { n: 'disabled.png', ct: 'image/png', sz: 5000, p: null, sk: 'disabled' },
        { n: 'blocked.exe', ct: 'application/octet-stream', sz: 999, p: null, sk: 'blocked' },
        { n: 'unavailable.bin', ct: 'application/octet-stream', sz: 10, p: null },
      ],
    });
    v('spoilerAtt', { a: ID.siti, c: 'Spoiler ahead!', at: [att(spoilerImg, 'SPOILER_secret.png', 'image/png', { w: 320, h: 200, sp: true })] });
    v('sticker', { a: ID.siti, st: [{ n: 'Cool Sticker', p: sticker }] });
    v('stickerXss', { a: ID.budi, st: [{ n: `${XSS.svg} sticker`, p: null }] });
    v('reactions', {
      a: ID.budi,
      c: 'The demo is out!',
      re: [
        { e: '👍', id: null, n: '👍', p: null, c: 3, me: true },
        { e: null, id: ID.emojiSmelter, n: 'smelter', p: emojiSmelter, c: 2, me: false },
        { e: null, id: ID.emojiDance, n: 'dance', p: null, c: 1 },
        { e: '🔥', id: null, n: '🔥', p: null, c: 12 },
      ],
    });
    v('poll', { a: ID.budi, poll: { q: `Choose an engine ${XSS.script}`, ans: [{ t: 'Godot', c: 4 }, { t: 'Unity', c: 2 }, { t: XSS.img, c: 0 }], exp: '2026-11-12T08:00:00.000Z' } });
    v('pinned', { a: ID.siti, c: 'Pinned message: meeting on Monday at 10.', pin: true });
    const edited = v('edited', { a: ID.budi, c: 'This message was edited.' });
    edited.ed = iso(Date.parse(edited.ts) + 5 * MIN);
    v('deleted', { a: ID.siti, c: 'Discord deleted this message after the archive captured it.', del: true });

    // day 3: system lines (already worded by the builder) and more
    const SYS = [
      [1, 'Solo Tester added Rina to the group.'],
      [2, 'Solo Tester removed Rina from the group.'],
      [3, 'Budi Santoso started a call that lasted 5 minutes.'],
      [4, 'Budi Santoso renamed the channel to message-variants'],
      [5, 'Budi Santoso changed the group icon.'],
      [6, 'Siti pinned a message in this channel.'],
      [7, `${XSS_USER_NAME} joined the server.`],
      [8, 'Budi Santoso just boosted the server!'],
      [9, 'Budi Santoso boosted the server! Studio Smelter reached Level 1!'],
      [10, 'Siti boosted the server! Studio Smelter reached Level 2!'],
      [11, 'Rina boosted the server! Studio Smelter reached Level 3!'],
      [12, 'Budi Santoso added Official Announcements to this channel.'],
      [18, 'Siti started a thread: Long thread.'],
      [21, 'Thread starter message.'],
      [22, 'Invite friends to the server to start chatting!'],
      [24, 'AutoMod blocked a message from Budi Santoso.'],
      [25, 'Rina subscribed as a Gold member.'],
      [27, 'Budi Santoso started a Stage: Casual chat'],
      [28, 'Budi Santoso ended a Stage: Casual chat'],
      [29, 'Siti is now speaking on the Stage.'],
      [31, 'Budi Santoso changed the Stage topic: Demo release'],
      [36, 'Suspicious activity mode was enabled.'],
      [44, 'Rina bought an item.'],
      [46, 'The "Choose an engine" poll ended. The winner was Godot.'],
    ];
    SYS.forEach(([ty, sys], i) => {
      const fields = { a: ID.budi, ty, sys };
      if (ty === 18) fields.th = { id: ID.thLong, n: 'Long thread', c: 620 };
      v(`sys${ty}`, fields, i === 0 ? 20 * 60 : 2);
    });
    v('threadStarter', { a: ID.siti, c: 'Let’s continue the discussion in the thread.', th: { id: ID.thLong, n: 'Long thread', c: 620 } });
    v('ghostNamed', { a: ID.ghostWithName, an: 'Deleted User', c: 'Message from a deleted account.' });
    v('ghostUnnamed', { a: ID.ghostNoName, c: 'Message with no author name.' });
    v('botPlain', { a: ID.bot, c: 'Hello! I’m a bot.' });
    v('xssScript', { a: ID.scripty, c: XSS.script });
    v('xssImg', { a: ID.xssUser, c: XSS.img });
    v('xssSvg', { a: ID.xssUser, c: XSS.svg });
    v('xssJs', { a: ID.scripty, c: XSS.js });
    v('xssMixed', { a: ID.scripty, c: `**${XSS.script}** _${XSS.img}_ \`${XSS.svg}\` ||${XSS.img}|| [${XSS.script}](https://example.com/aman) > ${XSS.js}` });
    v('separators', { a: ID.budi, c: 'Lines with \u2028Unicode and \u2029paragraph separators.' });
    v('mentionMe', { a: ID.budi, c: `Hi <@${ID.account}>, please check this.`, mn: [ID.account] });
    // Link spoofing: a right-to-left override in front of a URL, a URL-looking masked label, a look-alike host, a
    // masked link whose URL grows past 4,096 chars once normalised, and a channel mention inside a link label.
    const RLO = String.fromCharCode(0x202e);
    const CYR_A = String.fromCharCode(0x430);
    v('bidiLink', { a: ID.scripty, c: `Check ${RLO}https://evil.example/moc.knab.www//:sptth` });
    v('fakeLabel', { a: ID.scripty, c: '[https://www.paypal.com/signin](https://evil.example/login) please sign in' });
    v('punycode', { a: ID.scripty, c: `Sign in at https://${CYR_A}pple.com/login now` });
    v('longMasked', { a: ID.scripty, c: `before [text stays visible](https://a.example/${'é'.repeat(1400)}) after` });
    v('mentionInLink', { a: ID.budi, c: `[open <#${ID.chGeneral}> now](https://example.com/x)` });
    // Replies whose original is not in the archive: another (unarchived) channel, and an id that does not exist.
    v('replyElsewhere', { a: ID.budi, ty: 19, c: 'Reply to another channel.', ref: { id: '499999999999999990', ch: '499999999999999991', a: ID.siti, c: 'Message in another channel' } });
    // A raster image that claims to be 30,000 x 30,000 pixels is not decoded inline.
    v('hugeImage', { a: ID.siti, c: 'Very large image:', at: [att(xssNamedImg, 'large.png', 'image/png', { w: 30000, h: 30000 })] });
    v('last', { a: ID.account, c: 'Last message in the variants channel.' });
    messages.set(ID.chVariants, tl.list);
  }

  // ---- #discussion + its threads
  let tokenMessageId = '';
  {
    const tl = timeline('2026-10-01T03:00:00.000Z');
    for (let i = 1; i <= 40; i++) tl.add({ a: i % 2 ? ID.budi : ID.siti, c: `General discussion #${i}` }, 37);
    tl.list[5].th = { id: ID.thOld, n: 'Old thread', c: 5 };
    messages.set(ID.chDiscussion, tl.list);

    const long = timeline('2026-10-05T01:00:00.000Z');
    for (let i = 1; i <= 620; i++) {
      const m = long.add({ a: i % 3 ? ID.siti : ID.budi, c: `Thread reply #${i}` }, 4);
      if (i === 37) {
        m.c = `Important note: the code ${SEARCH_TOKEN} is used for the private build.`;
        tokenMessageId = m.id;
      }
    }
    messages.set(ID.thLong, long.list);

    const old = timeline('2026-08-01T10:00:00.000Z');
    for (let i = 1; i <= 5; i++) old.add({ a: ID.budi, c: `Old thread message ${i}` }, 30);
    messages.set(ID.thOld, old.list);

    const x = timeline('2026-10-20T10:00:00.000Z');
    x.add({ a: ID.xssUser, c: `Thread with an unsafe name ${XSS.svg}` });
    x.add({ a: ID.scripty, c: XSS.script });
    x.add({ a: ID.xssUser, c: XSS.img });
    messages.set(ID.thXss, x.list);
  }

  // ---- other guild A channels
  {
    const rules = timeline('2026-06-01T00:00:00.000Z');
    rules.add({ a: ID.budi, c: '1. Be respectful\n2. Avoid spam\n3. Read #announcements' });
    rules.add({ a: ID.budi, c: 'Rule violations receive a **warning**.' });
    rules.add({ a: ID.bot, c: 'Rules updated.', ed: '2026-06-02T00:00:00.000Z' });
    messages.set(ID.chRules, rules.list);

    const ann = timeline('2026-07-01T00:00:00.000Z');
    for (let i = 1; i <= 8; i++) ann.add({ a: ID.budi, c: `Official announcement #${i}` }, 24 * 60);
    ann.list[7].th = { id: ID.thAnnounce, n: 'Release 1.0 discussion', c: 2 };
    messages.set(ID.chAnnounce, ann.list);
    const annT = timeline('2026-07-09T00:00:00.000Z');
    annT.add({ a: ID.siti, c: 'Mantap, release 1.0!' });
    annT.add({ a: ID.budi, c: 'Thanks, everyone.' });
    messages.set(ID.thAnnounce, annT.list);

    const xssCh = timeline('2026-07-05T00:00:00.000Z');
    xssCh.add({ a: ID.scripty, c: 'Channel with an unsafe name.' });
    xssCh.add({ a: ID.scripty, c: XSS.svg });
    messages.set(ID.chXss, xssCh.list);

    const voice = timeline('2026-11-01T12:00:00.000Z');
    for (let i = 1; i <= 6; i++) voice.add({ a: i % 2 ? ID.budi : ID.rina, c: `Voice channel chat ${i}` }, 1);
    messages.set(ID.chVoice, voice.list);

    const gal = timeline('2026-10-10T09:00:00.000Z');
    gal.add({ a: ID.siti, c: 'The art team’s latest work.', at: [att(galleryImg, 'artwork.png', 'image/png', { w: 480, h: 270 })] });
    gal.add({ a: ID.budi, c: 'Great work!' });
    messages.set(ID.thMediaPost, gal.list);
  }

  // ---- forum: 12 posts
  const forumPosts = [];
  for (let i = 1; i <= 12; i++) {
    const id = forumPostId(i);
    const tl = timeline(`2026-09-${String(i + 1).padStart(2, '0')}T08:00:00.000Z`);
    const n = 1 + (i % 4);
    for (let k = 1; k <= n; k++) {
      tl.add(k === 1 ? { a: ID.budi, c: `**Job opening ${i}**: seeking a game programmer on a ${i}-week contract.` } : { a: k % 2 ? ID.siti : ID.rina, c: `I am interested in job opening ${i} (reply ${k}).` }, 45);
    }
    messages.set(id, tl.list);
    forumPosts.push({
      id,
      type: 11,
      name: i === 5 ? `${XSS.svg} job-openings` : `Job opening #${i}: ${['Programmer Unity', 'Artist 2D', 'Godot dev', 'QA tester'][i % 4]}`,
      archived: i >= 9,
      tags: i % 3 === 0 ? ['Paid', 'Remote'] : i % 2 ? ['Paid'] : ['Unpaid'],
    });
  }

  // ---- guild B (lost)
  {
    const talk = timeline('2025-12-01T10:00:00.000Z');
    for (let i = 1; i <= 10; i++) talk.add({ a: i % 2 ? ID.rina : ID.account, c: `Old chat ${i}` }, 90);
    messages.set(ID.chOldTalk, talk.list);
    const x = timeline('2025-12-05T10:00:00.000Z');
    x.add({ a: ID.scripty, c: 'Old channel with an unsafe name.' });
    x.add({ a: ID.xssUser, c: XSS.img });
    messages.set(ID.chOldXss, x.list);
  }

  // ---- DMs
  {
    const budi = timeline('2026-11-15T01:00:00.000Z');
    for (let i = 1; i <= 30; i++) budi.add({ a: i % 2 ? ID.budi : ID.account, c: `DM with Budi, message ${i}` }, 120);
    budi.list[12].at = [att(dmPhoto, 'screenshot.png', 'image/png', { w: 300, h: 300 })];
    Object.assign(budi.list[20], { ty: 19, ref: { id: budi.list[18].id, ch: ID.dmBudi, a: budi.list[18].a, c: budi.list[18].c } });
    messages.set(ID.dmBudi, budi.list);

    const x = timeline('2026-10-01T10:00:00.000Z');
    x.add({ a: ID.xssUser, c: `Hello from ${XSS_USER_NAME}` });
    x.add({ a: ID.xssUser, c: XSS.script });
    x.add({ a: ID.account, c: 'Who is this?' });
    messages.set(ID.dmXss, x.list);

    const g = timeline('2026-11-08T10:00:00.000Z');
    g.add({ a: ID.account, ty: 1, sys: 'Solo Tester added Rina to the group.' });
    for (let i = 1; i <= 8; i++) g.add({ a: [ID.account, ID.budi, ID.siti, ID.rina][i % 4], c: `Project group message ${i}` }, 30);
    g.add({ a: ID.budi, ty: 3, sys: 'Budi Santoso started a call that lasted 12 minutes.' });
    g.add({ a: ID.account, ty: 2, sys: 'Solo Tester removed Rina from the group.' });
    messages.set(ID.gdm, g.list);
  }

  // ---- manifest
  const stat = (id) => {
    const list = messages.get(id) || [];
    return {
      count: list.length,
      pages: Math.ceil(list.length / PAGE_SIZE),
      first: list.length ? list[0].ts : null,
      last: list.length ? list[list.length - 1].ts : null,
    };
  };
  const chan = (id, type, name, parentId, position, extra = {}) => ({
    id, type, name, parentId, position, topic: null, nsfw: false, ...stat(id), status: 'ok', threads: [], ...extra,
  });
  const thread = (id, type, name, extra = {}) => ({ id, type, name, ...stat(id), archived: false, tags: [], status: 'ok', ...extra });

  const guildA = {
    id: ID.guildA,
    name: 'Studio Smelter',
    icon: guildIconA,
    lost: false,
    categories: [
      { id: ID.catInfo, name: 'Info', position: 0 },
      { id: ID.catGeneral, name: 'General', position: 1 },
      { id: ID.catForum, name: 'Forum & Gallery', position: 2 },
      { id: ID.catVoice, name: `Voice ${XSS.img}`, position: 3 },
    ],
    channels: [
      chan(ID.chRules, 0, 'rules', null, 0, { topic: 'Read this server’s **rules** first.' }),
      chan(ID.chAnnounce, 5, 'announcements', ID.catInfo, 0, { threads: [thread(ID.thAnnounce, 10, 'Release 1.0 discussion')] }),
      chan(ID.chXss, 0, XSS.script, ID.catInfo, 1, { topic: `${XSS.img} unsafe topic` }),
      chan(ID.chGeneral, 0, 'general', ID.catGeneral, 0, { topic: 'General team chat. See also <#430000000000000005>.' }),
      chan(ID.chDiscussion, 0, 'discussion', ID.catGeneral, 1, {
        threads: [
          thread(ID.thLong, 11, 'Long thread'),
          thread(ID.thOld, 11, 'Old thread', { archived: true }),
          thread(ID.thXss, 12, XSS.img),
        ],
      }),
      chan(ID.chVariants, 0, 'message-variants', ID.catGeneral, 2, { topic: 'Every message variant for testing the viewer.' }),
      chan(ID.chNoAccess, 0, 'admin-only', ID.catGeneral, 3, { status: 'no_access' }),
      chan(ID.chEmpty, 0, 'empty', ID.catGeneral, 4, { status: 'empty' }),
      chan(ID.chError, 0, 'failed', ID.catGeneral, 5, { status: 'error' }),
      chan(ID.chSkipped, 0, 'skipped', ID.catGeneral, 6, { status: 'skipped', nsfw: true }),
      chan(ID.chForum, 15, 'job-openings', ID.catForum, 0, {
        topic: 'Post job openings here.',
        threads: forumPosts.map((p) => thread(p.id, p.type, p.name, { archived: p.archived, tags: p.tags })),
      }),
      chan(ID.chMedia, 16, 'gallery', ID.catForum, 1, { threads: [thread(ID.thMediaPost, 11, 'Latest work', { tags: ['Art'] })] }),
      chan(ID.chVoice, 2, 'Voice Room', ID.catVoice, 0),
      chan(ID.chStage, 13, 'Stage', ID.catVoice, 1, { status: 'empty' }),
    ],
  };
  const guildB = {
    id: ID.guildB,
    name: `Former Server ${XSS.svg}`,
    icon: null,
    lost: true,
    categories: [{ id: ID.catOld, name: 'Archive', position: 0 }],
    channels: [chan(ID.chOldTalk, 0, 'chat', ID.catOld, 0), chan(ID.chOldXss, 0, XSS.img, ID.catOld, 1)],
  };
  const dm = (id, type, name, recipients) => ({ id, type, name, icon: null, recipients, ...stat(id) });
  // Deliberately NOT in activity order: the viewer sorts DMs newest first itself.
  const dms = [dm(ID.dmXss, 1, XSS_USER_NAME, [ID.xssUser]), dm(ID.dmBudi, 1, 'Budi Santoso', [ID.budi]), dm(ID.gdm, 3, null, [ID.budi, ID.siti, ID.rina])];

  const allChannels = [...guildA.channels, ...guildB.channels];
  const allThreads = allChannels.flatMap((c) => c.threads);
  let totalMessages = 0;
  for (const list of messages.values()) totalMessages += list.length;
  const skipped = [...messages.values()].flat().flatMap((m) => m.at || []).filter((a) => a.sk).length;
  const manifest = {
    format: 'discord-solo-archive/1',
    app: { name: 'Discord Solo', version: '0.1.0' },
    generatedAt: '2026-11-19T10:00:00.000Z',
    account: { id: ID.account, username: 'solo', globalName: 'Solo Tester', avatar: av.account },
    options: { scope: 'all', from: null, to: null, includeMedia: true, guildIds: null },
    counts: {
      guilds: 2,
      channels: allChannels.length,
      threads: allThreads.length,
      dms: dms.length,
      messages: totalMessages,
      media: media.count,
      mediaSkipped: skipped,
      users: Object.keys(users).length,
    },
    pageSize: PAGE_SIZE,
    dms,
    guilds: [guildA, guildB],
  };

  // ---- write data/
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const HEAD = 'window.SOLO_ARCHIVE = window.SOLO_ARCHIVE || {};\n';
  write('data/manifest.js', `${HEAD}window.SOLO_ARCHIVE.manifest = ${JSON.stringify(manifest)};\n`);
  write('data/users.js', `${HEAD}window.SOLO_ARCHIVE.users = ${JSON.stringify(users)};\n`);
  let chunks = 0;
  for (const [id, list] of messages) {
    const pages = Math.ceil(list.length / PAGE_SIZE);
    for (let n = 1; n <= pages; n++) {
      const slice = list.slice((n - 1) * PAGE_SIZE, n * PAGE_SIZE);
      write(`data/c/${id}/${n}.js`, `window.SOLO_ARCHIVE.page(${JSON.stringify(id)}, ${n}, ${JSON.stringify(slice)});\n`);
      chunks++;
    }
  }

  // ---- write json/ (for machines; the viewer never reads it)
  const rawUser = (id) => ({ id, username: users[id].u, global_name: users[id].n, avatar: users[id].a ? 'sample' : null, bot: users[id].b === true });
  const pretty = (v) => `${JSON.stringify(v, null, 2)}\n`;
  write('json/account.json', pretty({ id: ID.account, username: 'solo', global_name: 'Solo Tester', avatar: 'sample', _media: { avatar: av.account } }));
  write('json/users.json', pretty(Object.keys(users).map(rawUser)));
  write('json/relationships.json', pretty([{ id: ID.budi, type: 1, user: rawUser(ID.budi) }, { id: ID.siti, type: 1, user: rawUser(ID.siti) }]));
  write('json/guilds.json', pretty([guildA, guildB].map((g) => ({ id: g.id, name: g.name, icon: g.icon ? 'sample' : null, lost: g.lost, _media: g.icon ? { icon: g.icon } : {} }))));
  const rawChannels = [
    ...dms.map((d) => ({ id: d.id, type: d.type, name: d.name, recipients: d.recipients.map(rawUser) })),
    ...[guildA, guildB].flatMap((g) => [
      ...g.categories.map((c) => ({ id: c.id, type: 4, guild_id: g.id, name: c.name, position: c.position })),
      ...g.channels.flatMap((c) => [
        { id: c.id, type: c.type, guild_id: g.id, parent_id: c.parentId, name: c.name, position: c.position, topic: c.topic, nsfw: c.nsfw },
        ...c.threads.map((t) => ({ id: t.id, type: t.type, guild_id: g.id, parent_id: c.id, name: t.name, thread_metadata: { archived: t.archived }, applied_tags: t.tags })),
      ]),
    ]),
  ];
  write('json/channels.json', pretty(rawChannels));
  write('json/export.json', pretty({ format: manifest.format, app: manifest.app, generatedAt: manifest.generatedAt, options: manifest.options, counts: manifest.counts, chunks, sample: true }));
  for (const [id, list] of messages) {
    const lines = list.map((m) => {
      const mediaMap = {};
      const attachments = (m.at || []).map((a, i) => {
        const url = `https://cdn.discordapp.com/attachments/${id}/${m.id}${i}/${encodeURIComponent(a.n)}`;
        if (a.p) mediaMap[url] = a.p;
        return { id: `${m.id}${i}`, filename: a.n, size: a.sz, content_type: a.ct, url };
      });
      return JSON.stringify({
        id: m.id,
        channel_id: id,
        type: m.ty,
        content: m.c || '',
        timestamp: m.ts,
        edited_timestamp: m.ed || null,
        author: { id: m.a, username: users[m.a] ? users[m.a].u : m.an || 'unknown', global_name: users[m.a] ? users[m.a].n : m.an || null },
        attachments,
        embeds: [],
        _media: mediaMap,
      });
    });
    write(`json/messages/${id}.jsonl`, `${lines.join('\n')}\n`);
  }

  write(
    'README.txt',
    [
      'Sample archive from Discord Solo, format discord-solo-archive/1',
      '',
      'Extract the entire ZIP into a folder, then open index.html in a browser.',
      'All archive files are available offline in this folder:',
      '  index.html, assets/   offline viewer',
      '  data/                 viewer data (manifest, users, and batches of 500 messages)',
      '  json/                 raw data for other programs (one Discord message per line)',
      '  media/                downloaded files (attachments, embedded images, avatars, icons, emoji, stickers)',
      '',
      'Sample archive written by scripts/make-sample-archive.mjs (synthetic data, for testing the viewer).',
      'Open index.html from disk; no network and no server are needed.',
      '',
    ].join('\n'),
  );

  // ---- viewer
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
  fs.copyFileSync(path.join(VIEWER_DIR, 'index.html'), path.join(root, 'index.html'));
  fs.copyFileSync(path.join(VIEWER_DIR, 'viewer.js'), path.join(root, 'assets', 'viewer.js'));
  fs.copyFileSync(path.join(VIEWER_DIR, 'viewer.css'), path.join(root, 'assets', 'viewer.css'));

  return {
    dir: root,
    manifest,
    users,
    chunks,
    variant,
    tokenMessageId,
    generalIds: messages.get(ID.chGeneral).map((m) => m.id),
    media: { photo, gif, svg, webm, wav, pdf, txt: txtFile, html: htmlFile, emojiSmelter, sticker, embedImg, spoilerImg },
  };
}

// ---------------------------------------------------------------------------------------------- CLI
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const out = process.argv[2];
  if (!out || out.startsWith('-')) {
    console.error('usage: node scripts/make-sample-archive.mjs <outDir>');
    process.exit(2);
  }
  try {
    const r = makeSampleArchive(out);
    const c = r.manifest.counts;
    console.log(`sample archive written to ${r.dir}`);
    console.log(`  ${c.messages} messages in ${r.chunks} chunks, ${c.guilds} guilds, ${c.channels} channels, ${c.threads} threads, ${c.dms} DMs, ${c.media} media files`);
    console.log(`  open: file://${path.join(r.dir, 'index.html')}`);
  } catch (e) {
    console.error(String(e && e.message ? e.message : e));
    process.exit(1);
  }
}
