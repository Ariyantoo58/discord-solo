// Small, valid, deterministic files for the fake Discord CDN (test only): PNG, GIF, JPEG, PDF, ZIP, text.
// Everything is generated with node:zlib; nothing is read from disk.

import zlib from "node:zlib";

/** A 32x24 baseline JPEG (313 bytes, blue band over orange), made once with PIL and embedded. */
const TINY_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQ" +
  "YEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAYACAD" +
  "ASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAAAAQB/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/EABcBAQEBAQAAAAAAAAAAAAAAAAAGAQP/xAAY" +
  "EQACAwAAAAAAAAAAAAAAAAAAFWOh4f/aAAwDAQACEQMRAD8A0Vjm+jvDUMlaSCsH0d4EMlaAE8UIAAf/2Q==";

/** The embedded JPEG and its real size. */
export const TINY_JPEG = Object.freeze({ bytes: Buffer.from(TINY_JPEG_BASE64, "base64"), width: 32, height: 24 });

/** A 32x32 lossless WebP (32 bytes, solid blurple), made once with PIL and embedded. */
export const TINY_WEBP = Object.freeze({
  bytes: Buffer.from("UklGRhgAAABXRUJQVlA4TAwAAAAvH8AHAGhZsSrf/wA=", "base64"),
  width: 32,
  height: 32,
});

export const CONTENT_TYPES = Object.freeze({
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  zip: "application/zip",
  bin: "application/octet-stream",
  json: "application/json",
});

/**
 * The media kind of a filename, from its extension (png | jpg | gif | webp | pdf | txt | zip | bin).
 * @param {string} filename
 * @returns {string}
 */
export function kindFromFilename(filename) {
  const ext = String(filename).toLowerCase().split(".").pop();
  if (ext === "png") return "png";
  if (ext === "webp") return "webp";
  if (ext === "jpg" || ext === "jpeg") return "jpg";
  if (ext === "gif") return "gif";
  if (ext === "pdf") return "pdf";
  if (ext === "txt" || ext === "md" || ext === "log" || ext === "csv") return "txt";
  if (ext === "zip") return "zip";
  return "bin";
}

/**
 * A stable RGB colour derived from any id string (FNV-1a).
 * @param {string} id
 * @returns {[number, number, number]}
 */
export function colorFromId(id) {
  let h = 0x811c9dc5;
  for (const ch of String(id)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return [48 + (h & 0x9f), 48 + ((h >>> 8) & 0x9f), 48 + ((h >>> 16) & 0x9f)];
}

const pngChunk = (type, data) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typed) >>> 0);
  return Buffer.concat([length, typed, crc]);
};

/**
 * A solid-colour RGB PNG (a darker band across the top third so it is not one flat colour).
 * @param {number} width
 * @param {number} height
 * @param {[number, number, number]} rgb
 * @returns {Buffer}
 */
export function makePng(width, height, rgb) {
  const w = Math.max(1, Math.min(4096, Math.floor(width)));
  const h = Math.max(1, Math.min(4096, Math.floor(height)));
  const rowLength = 1 + w * 3;
  const light = Buffer.alloc(rowLength);
  const dark = Buffer.alloc(rowLength);
  for (let x = 0; x < w; x += 1) {
    for (let c = 0; c < 3; c += 1) {
      light[1 + x * 3 + c] = rgb[c];
      dark[1 + x * 3 + c] = Math.floor(rgb[c] * 0.6);
    }
  }
  const raw = Buffer.alloc(rowLength * h);
  for (let y = 0; y < h; y += 1) (y < Math.ceil(h / 3) ? dark : light).copy(raw, y * rowLength);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * A solid-colour GIF89a. LZW is written "uncompressed": a CLEAR code every 2 pixels keeps the code width at 3 bits,
 * which every decoder accepts.
 * @param {number} width
 * @param {number} height
 * @param {[number, number, number]} rgb
 * @returns {Buffer}
 */
export function makeGif(width, height, rgb) {
  const w = Math.max(1, Math.min(512, Math.floor(width)));
  const h = Math.max(1, Math.min(512, Math.floor(height)));
  const header = Buffer.alloc(13);
  header.write("GIF89a", 0, "ascii");
  header.writeUInt16LE(w, 6);
  header.writeUInt16LE(h, 8);
  header[10] = 0x91; // global colour table, 2 bits of colour resolution, 4 entries
  const palette = Buffer.from([...rgb, 0, 0, 0, 255, 255, 255, 0, 0, 0]);
  const descriptor = Buffer.alloc(10);
  descriptor[0] = 0x2c;
  descriptor.writeUInt16LE(w, 5);
  descriptor.writeUInt16LE(h, 7);
  const CLEAR = 4;
  const EOI = 5;
  const bytes = [];
  let acc = 0;
  let bits = 0;
  const emit = (code) => {
    acc |= code << bits;
    bits += 3;
    while (bits >= 8) {
      bytes.push(acc & 0xff);
      acc >>>= 8;
      bits -= 8;
    }
  };
  emit(CLEAR);
  const total = w * h;
  for (let i = 0; i < total; i += 1) {
    if (i > 0 && i % 2 === 0) emit(CLEAR);
    emit(0);
  }
  emit(EOI);
  if (bits > 0) bytes.push(acc & 0xff);
  const blocks = [];
  for (let i = 0; i < bytes.length; i += 255) {
    const slice = bytes.slice(i, i + 255);
    blocks.push(Buffer.from([slice.length, ...slice]));
  }
  return Buffer.concat([
    header,
    palette,
    descriptor,
    Buffer.from([2]), // LZW minimum code size
    ...blocks,
    Buffer.from([0x00, 0x3b]),
  ]);
}

/**
 * A one-page PDF showing one line of ASCII text, with a correct xref table.
 * @param {string} text
 * @returns {Buffer}
 */
export function makePdf(text) {
  const safe = String(text)
    .replace(/[^\x20-\x7e]/g, "?")
    .replace(/[\\()]/g, (c) => `\\${c}`);
  const stream = `BT /F1 16 Tf 24 96 Td (${safe}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/**
 * A ZIP archive with STORED (uncompressed) entries.
 * @param {{name: string, data: Buffer|string}[]} entries
 * @returns {Buffer}
 */
export function makeZip(entries) {
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), "utf8");
    const crc = zlib.crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/**
 * The bytes of one generated file.
 * @param {{kind: string, id: string, width?: number, height?: number, text?: string, filename?: string}} spec
 * @returns {Buffer}
 */
export function makeFile(spec) {
  const rgb = colorFromId(spec.id);
  switch (spec.kind) {
    case "png":
      return makePng(spec.width || 32, spec.height || 32, rgb);
    case "gif":
      return makeGif(spec.width || 32, spec.height || 32, rgb);
    case "jpg":
      return TINY_JPEG.bytes;
    case "webp":
      return TINY_WEBP.bytes;
    case "pdf":
      return makePdf(spec.text || `Fake Discord PDF ${spec.id}`);
    case "txt":
      return Buffer.from(spec.text ?? `Fake Discord text file ${spec.id}\nline 2\n`, "utf8");
    case "zip":
      return makeZip([
        { name: "README.txt", data: `Fake Discord zip ${spec.id}\n` },
        { name: "assets/sprite.png", data: makePng(16, 16, rgb) },
      ]);
    default: {
      const out = Buffer.alloc(spec.size && spec.size < 65536 ? spec.size : 1024);
      for (let i = 0; i < out.length; i += 1) out[i] = (i * 31 + rgb[0]) & 0xff;
      return out;
    }
  }
}

const imageCache = new Map();

/**
 * A cached small image for the image CDN paths (avatars, icons, emojis, stickers, external proxy).
 * @param {string} key cache key (path)
 * @param {"png"|"gif"|"jpg"|"webp"} kind
 * @param {string} seed what the colour derives from
 * @param {number} [size]
 * @returns {Buffer}
 */
export function cdnImage(key, kind, seed, size = 32) {
  const cacheKey = `${kind}:${key}:${size}`;
  let bytes = imageCache.get(cacheKey);
  if (!bytes) {
    const rgb = colorFromId(seed);
    if (kind === "jpg") bytes = TINY_JPEG.bytes;
    else if (kind === "webp") bytes = TINY_WEBP.bytes;
    else if (kind === "gif") bytes = makeGif(size, size, rgb);
    else bytes = makePng(size, size, rgb);
    if (imageCache.size > 500) imageCache.delete(imageCache.keys().next().value);
    imageCache.set(cacheKey, bytes);
  }
  return bytes;
}
