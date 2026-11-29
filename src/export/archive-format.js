// Raw Discord message -> the compact viewer message of FORMAT.md (discord-solo-archive/1). Pure.
// `media` = Map(url_key -> { path: "media/aa/<sha>.<ext>" | null, status }) for the files the export holds.
import { mediaUrlKey } from "../media/media.js";

const CONTENT_TYPES = new Set([0, 19, 20, 23]);
const MEDIA_RE = /^media\/[0-9a-f]{2}\/[0-9a-f]{64}\.[a-z0-9]{1,8}$/;

const iso = (v) => {
  if (!v) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};
const nameOf = (u) => (u ? u.global_name || u.username || undefined : undefined);

function mediaFor(media, url) {
  if (!url) return { p: null, status: "missing" };
  const entry = media.get(mediaUrlKey(url));
  if (!entry) return { p: null, status: "missing" };
  return { p: entry.path && MEDIA_RE.test(entry.path) ? entry.path : null, status: entry.status };
}

const SKIP = { too_large: "too_large", failed: "failed", blocked: "blocked", pending: "failed", missing: "disabled" };

function attachments(list, media, includeMedia) {
  return (Array.isArray(list) ? list : []).map((a) => {
    const { p, status } = mediaFor(media, a?.url || a?.proxy_url);
    const out = { n: String(a?.filename ?? "file") };
    if (a?.content_type) out.ct = String(a.content_type);
    if (Number.isFinite(a?.size)) out.sz = a.size;
    if (Number.isInteger(a?.width)) out.w = a.width;
    if (Number.isInteger(a?.height)) out.h = a.height;
    if (p) out.p = p;
    else out.sk = includeMedia ? SKIP[status] || "failed" : "disabled";
    if (String(a?.filename ?? "").startsWith("SPOILER_") || (Number(a?.flags) & 8) !== 0) out.sp = true;
    return out;
  });
}

function embeds(list, media) {
  return (Array.isArray(list) ? list : []).map((e) => {
    const out = {};
    if (e?.type) out.ty = String(e.type);
    if (e?.title) out.ti = String(e.title);
    if (e?.url) out.u = String(e.url);
    if (e?.description) out.de = String(e.description);
    if (Number.isInteger(e?.color)) out.co = e.color;
    if (e?.author?.name) out.au = { n: String(e.author.name), ...(e.author.url ? { u: String(e.author.url) } : {}) };
    if (Array.isArray(e?.fields) && e.fields.length) {
      out.fi = e.fields.map((f) => ({ n: String(f?.name ?? ""), v: String(f?.value ?? ""), ...(f?.inline ? { il: true } : {}) }));
    }
    for (const [key, part] of [
      ["im", e?.image],
      ["th", e?.thumbnail],
    ]) {
      if (!part) continue;
      const { p } = mediaFor(media, part.proxy_url || part.url);
      out[key] = {
        ...(p ? { p } : {}),
        ...(part.url ? { u: String(part.url) } : {}),
        ...(Number.isInteger(part.width) ? { w: part.width } : {}),
        ...(Number.isInteger(part.height) ? { h: part.height } : {}),
      };
    }
    if (e?.video?.url) out.vi = { u: String(e.video.url) };
    if (e?.footer?.text) out.fo = { t: String(e.footer.text) };
    if (e?.provider?.name) out.pr = { n: String(e.provider.name) };
    if (e?.timestamp) out.ts = iso(e.timestamp);
    return out;
  });
}

function customEmojiMap(texts, media) {
  const map = {};
  for (const text of texts) {
    for (const m of String(text || "").matchAll(/<(a?):[A-Za-z0-9_~]{1,64}:(\d{5,25})>/g)) {
      const id = m[2];
      if (map[id]) continue;
      for (const ext of m[1] ? ["gif", "png"] : ["png", "gif"]) {
        const entry = media.get(`emoji:${id}:${ext}`);
        if (entry?.path && MEDIA_RE.test(entry.path)) {
          map[id] = entry.path;
          break;
        }
      }
    }
  }
  return map;
}

/** Indonesian system line for non-content message types (the viewer shows it as-is, as text). */
export function systemLine(m, authorName, mentionName) {
  const who = authorName || "Seseorang";
  const target = mentionName || "seseorang";
  switch (m.type) {
    case 1:
      return `${who} menambahkan ${target} ke grup.`;
    case 2:
      return `${who} mengeluarkan ${target} dari grup.`;
    case 3:
      return `${who} memulai panggilan.`;
    case 4:
      return `${who} mengganti nama channel: ${m.content || ""}`.trim();
    case 5:
      return `${who} mengganti ikon channel.`;
    case 6:
      return `${who} menyematkan sebuah pesan.`;
    case 7:
      return `${who} bergabung ke server.`;
    case 8:
      return `${who} mem-boost server.`;
    case 9:
    case 10:
    case 11:
      return `${who} mem-boost server; server naik ke Level ${m.type - 8}.`;
    case 12:
      return `${who} mengikuti channel ini.`;
    case 18:
      return `${who} membuat thread: ${m.content || ""}`.trim();
    case 21:
      return "Pesan pembuka thread.";
    case 22:
      return "Pengingat undangan server.";
    case 24:
      return "Aksi AutoMod.";
    case 27:
      return `${who} memulai Stage.`;
    case 28:
      return `${who} mengakhiri Stage.`;
    case 46:
      return "Hasil polling.";
    default:
      return `Pesan sistem (jenis ${m.type}).`;
  }
}

/** One raw Discord message -> the compact archive message. */
export function compactMessage(m, { media, includeMedia = true, deletedAt = null }) {
  const out = { id: String(m.id), ts: iso(m.timestamp) || undefined, a: m.author?.id ? String(m.author.id) : "0", ty: Number(m.type) || 0 };
  const an = nameOf(m.author);
  if (an) out.an = an;
  if (m.edited_timestamp) out.ed = iso(m.edited_timestamp);
  if (deletedAt) out.del = true;
  if (typeof m.content === "string" && m.content && CONTENT_TYPES.has(out.ty)) out.c = m.content;
  if (!CONTENT_TYPES.has(out.ty)) out.sys = systemLine(m, an, nameOf(m.mentions?.[0]));

  const ref = m.message_reference;
  const isForward = ref && Number(ref.type) === 1;
  if (ref && !isForward && (out.ty === 19 || out.ty === 21 || m.referenced_message !== undefined)) {
    const r = m.referenced_message;
    out.ref = {
      id: ref.message_id ? String(ref.message_id) : null,
      ...(ref.channel_id ? { ch: String(ref.channel_id) } : {}),
      ...(r?.author?.id ? { a: String(r.author.id) } : {}),
      ...(typeof r?.content === "string" ? { c: r.content.slice(0, 200) } : {}),
      ...(r ? {} : { missing: true }),
    };
  }
  if (Array.isArray(m.message_snapshots) && m.message_snapshots.length) {
    out.fw = m.message_snapshots.map((s) => {
      const sm = s?.message || {};
      return {
        ...(sm.timestamp ? { ts: iso(sm.timestamp) } : {}),
        ...(typeof sm.content === "string" ? { c: sm.content } : {}),
        at: attachments(sm.attachments, media, includeMedia),
        em: embeds(sm.embeds, media),
        ...(ref?.channel_id ? { ch: String(ref.channel_id) } : {}),
      };
    });
  }
  const at = attachments(m.attachments, media, includeMedia);
  if (at.length) out.at = at;
  const em = embeds(m.embeds, media);
  if (em.length) out.em = em;
  if (Array.isArray(m.sticker_items) && m.sticker_items.length) {
    out.st = m.sticker_items.map((s) => {
      const entry = media.get(`sticker:${s?.id}`);
      return { n: String(s?.name ?? "sticker"), ...(entry?.path && MEDIA_RE.test(entry.path) ? { p: entry.path } : {}) };
    });
  }
  if (Array.isArray(m.reactions) && m.reactions.length) {
    out.re = m.reactions.map((r) => {
      const id = r?.emoji?.id ? String(r.emoji.id) : null;
      const entry = id ? media.get(`emoji:${id}:${r.emoji.animated ? "gif" : "png"}`) : null;
      return {
        e: id ? null : String(r?.emoji?.name ?? "?"),
        id,
        n: String(r?.emoji?.name ?? "?"),
        p: entry?.path && MEDIA_RE.test(entry.path) ? entry.path : null,
        c: Number(r?.count) || 0,
        ...(r?.me ? { me: true } : {}),
      };
    });
  }
  if (Array.isArray(m.mentions) && m.mentions.length) out.mn = m.mentions.map((u) => String(u?.id)).filter(Boolean);
  if (m.pinned) out.pin = true;
  if (m.thread?.id) out.th = { id: String(m.thread.id), n: String(m.thread.name ?? "thread"), c: Number(m.thread.message_count) || 0 };
  if (m.poll?.question) {
    const counts = new Map((Array.isArray(m.poll.results?.answer_counts) ? m.poll.results.answer_counts : []).map((c) => [c?.id, c?.count]));
    out.poll = {
      q: String(m.poll.question.text ?? ""),
      ans: (Array.isArray(m.poll.answers) ? m.poll.answers : []).map((a) => ({ t: String(a?.poll_media?.text ?? ""), c: Number(counts.get(a?.answer_id)) || 0 })),
      ...(m.poll.expiry ? { exp: iso(m.poll.expiry) } : {}),
    };
  }
  const texts = [m.content, ...(m.message_snapshots || []).map((s) => s?.message?.content), ...(m.embeds || []).map((e) => e?.description)];
  const emj = customEmojiMap(texts, media);
  if (Object.keys(emj).length) out.emj = emj;
  return out;
}
