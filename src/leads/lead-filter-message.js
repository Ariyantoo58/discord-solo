// Vendored verbatim from discord-servers @ 6fb48947: src/services/ai/lead-filter-message.js (see UPSTREAM.md).
/**
 * THE filter's USER message, contract v2 with the Truck (2026-11-19): user_message_template.md + the Truck's
 * byte-exact vectors (tests/fixtures/lead-filter/template_vectors.json, template v1.1: 40 cases, the Truck's own
 * builder matches all of them). ONE format, byte for byte the same in jala and the Truck; the SYSTEM message is
 * lead_filter.text, verbatim.
 *
 *   source: <discord|web|manual>
 *   server: <server name | ->
 *   channel: <#channel | web source name | ->
 *   thread_title: <forum post title | ->
 *   posted_at: <YYYY-MM-DDTHH:MM:SSZ | unknown>
 *   judged_at: <YYYY-MM-DDTHH:MM:SSZ>
 *   author_is_bot: <true|false|unknown>
 *   url: <link | ->
 *   input: <text|screenshot>
 *   body:
 *   <body>
 *
 * Lines joined with LF, nothing before the first line, nothing after the body (an empty body ends the message in
 * "body:" + LF). The rules (the vectors' "rules", pinned by the Truck owner):
 * - a header value: NUL removed; CR, LF, TAB and (template v1.1, 2026-11-19) VT, FF, U+0085, U+2028, U+2029 -> one
 *   space each; runs of 2+ U+0020 -> one; trimmed with the String.prototype.trim set; cut to its first 200 Unicode
 *   CODE POINTS; empty -> "-".
 * - discord: channel = "#" + the cleaned name, then cut to 200 code points; an empty name gives "-" (no "#"). For a
 *   forum post the channel is the PARENT forum channel and thread_title is the post's title.
 * - web: server is always "-"; channel = the source name. manual (and any other source): server and channel as given.
 * - posted_at / judged_at: YYYY-MM-DD, "T" or space, HH:MM:SS, optional "." + digits, optional "Z" / +HH / +HHMM /
 *   +HH:MM / -...; no offset = UTC; ASCII digits only, nothing trimmed before the match. Output in UTC, the fraction
 *   dropped (floored, never rounded), a 4-digit year. Anything else, a date / time that does not exist, an offset over
 *   23 h or 59 min, a UTC result outside the years 1-9999 -> "unknown". judged_at = the time of THIS call.
 * - author_is_bot: only a real true / false; anything else -> "unknown". input: "screenshot", else "text".
 * - body: NUL removed, trimmed (same trim set), cut to its first 6,000 code points; inner CR / LF / TAB kept; not
 *   re-trimmed after the cut.
 *
 * Pure: no I/O.
 */

export const FILTER_HEADER_MAX_CODE_POINTS = 200;
export const FILTER_BODY_MAX_CODE_POINTS = 6000;

const NUL = "\u0000";
// Line and tab characters of a header value (v1.1 adds VT, FF, NEL, LINE SEPARATOR, PARAGRAPH SEPARATOR): one space each.
const LINE_BREAKS = /[\r\n\t\v\f\u0085\u2028\u2029]/g;
const SPACE_RUN = / {2,}/g;

const asText = (value) => (value === null || value === undefined ? "" : String(value));

/** The first `max` Unicode code points of `text` (never half of a surrogate pair). */
export function firstCodePoints(text, max) {
  // A string of at most `max` UTF-16 units has at most `max` code points: nothing to cut.
  if (text.length <= max) return text;
  return Array.from(text).slice(0, Math.max(0, max)).join("");
}

/**
 * A header value before its cut: NUL removed, CR / LF / TAB / VT / FF / U+0085 / U+2028 / U+2029 -> space, runs of
 * spaces -> one, trimmed.
 */
export function cleanOneLine(value) {
  return asText(value).replaceAll(NUL, "").replace(LINE_BREAKS, " ").replace(SPACE_RUN, " ").trim();
}

/** A header value as it goes into the message ("-" when empty). */
export function cleanHeaderValue(value) {
  const text = firstCodePoints(cleanOneLine(value), FILTER_HEADER_MAX_CODE_POINTS);
  return text || "-";
}

/** The body as it goes into the message: NUL removed, trimmed, cut to 6,000 code points (not re-trimmed). */
export function cleanFilterBody(value) {
  return firstCodePoints(asText(value).replaceAll(NUL, "").trim(), FILTER_BODY_MAX_CODE_POINTS);
}

/**
 * jala's body for a post: cleanFilterBody, then trimmed once more. The result passes cleanFilterBody UNCHANGED, so
 * the body jala sends = caught_opportunities.filter_body = the body the Truck sends when it rebuilds the message from
 * that column (its builder cleans its input again; a cut that ended on whitespace would otherwise lose that
 * whitespace on the Truck's side only).
 */
export function toFilterBody(raw) {
  return cleanFilterBody(raw).trim();
}

const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)?$/;
const pad2 = (n) => String(n).padStart(2, "0");
const isLeap = (year) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const daysInMonth = (year, month) => [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];

/**
 * posted_at / judged_at: a Date or a timestamp string -> "YYYY-MM-DDTHH:MM:SSZ" (UTC, fraction floored) or "unknown"
 * (missing, another shape, or a date / time / offset that does not exist).
 */
export function formatFilterTimestamp(value) {
  let text = value;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "unknown";
    text = value.toISOString();
  }
  if (typeof text !== "string") return "unknown";
  const match = TIMESTAMP.exec(text);
  if (!match) return "unknown";
  const [, y, mo, d, h, mi, s, , offset] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return "unknown";
  if (hour > 23 || minute > 59 || second > 59) return "unknown";
  let offsetMinutes = 0;
  if (offset && offset !== "Z") {
    const digits = offset.slice(1).replace(":", "");
    const offsetHours = Number(digits.slice(0, 2));
    const offsetMins = digits.length > 2 ? Number(digits.slice(2, 4)) : 0;
    if (offsetHours > 23 || offsetMins > 59) return "unknown";
    offsetMinutes = (offset[0] === "+" ? 1 : -1) * (offsetHours * 60 + offsetMins);
  }
  // setUTCFullYear: Date.UTC would read the years 0-99 as 1900-1999.
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, 0);
  const utc = new Date(local.getTime() - offsetMinutes * 60000);
  const utcYear = utc.getUTCFullYear();
  if (utcYear < 1 || utcYear > 9999) return "unknown";
  return (
    `${String(utcYear).padStart(4, "0")}-${pad2(utc.getUTCMonth() + 1)}-${pad2(utc.getUTCDate())}` +
    `T${pad2(utc.getUTCHours())}:${pad2(utc.getUTCMinutes())}:${pad2(utc.getUTCSeconds())}Z`
  );
}

/**
 * THE filter's USER message from its inputs (the vectors' shape: { source, server, channel, thread_title, posted_at,
 * judged_at, author_is_bot, url, input, body }; values BEFORE any cleaning, null = missing).
 */
export function renderFilterUserMessage(input = {}) {
  const source = input.source;
  let server;
  let channel;
  if (source === "discord") {
    server = cleanHeaderValue(input.server);
    const name = cleanOneLine(input.channel);
    channel = name ? firstCodePoints(`#${name}`, FILTER_HEADER_MAX_CODE_POINTS) : "-";
  } else if (source === "web") {
    server = "-";
    channel = cleanHeaderValue(input.channel);
  } else {
    server = cleanHeaderValue(input.server);
    channel = cleanHeaderValue(input.channel);
  }
  const authorIsBot = input.author_is_bot === true ? "true" : input.author_is_bot === false ? "false" : "unknown";
  return [
    `source: ${cleanHeaderValue(source)}`,
    `server: ${server}`,
    `channel: ${channel}`,
    `thread_title: ${cleanHeaderValue(input.thread_title)}`,
    `posted_at: ${formatFilterTimestamp(input.posted_at)}`,
    `judged_at: ${formatFilterTimestamp(input.judged_at)}`,
    `author_is_bot: ${authorIsBot}`,
    `url: ${cleanHeaderValue(input.url)}`,
    `input: ${input.input === "screenshot" ? "screenshot" : "text"}`,
    "body:",
    cleanFilterBody(input.body),
  ].join("\n");
}

const DIGITS = /^\d+$/;

/** A Discord message link from its server / channel / message ids, or null unless all three are digits. */
export function discordMessageUrl(serverId, channelId, messageId) {
  const ids = [serverId, channelId, messageId].map(asText);
  if (!ids.every((id) => DIGITS.test(id))) return null;
  return `https://discord.com/channels/${ids[0]}/${ids[1]}/${ids[2]}`;
}

const nonEmpty = (value) => (typeof value === "string" && value !== "" ? value : null);
const timestampText = (value) => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return typeof value === "string" ? value : null;
};

/**
 * The message inputs of a caught_opportunities row, by the Truck's row mapping (template_vectors.json
 * "row_mapping_truck"): source "discord"; server = server_name; channel = parent_channel_name when the row has one,
 * else channel_name; thread_title; posted_at = message_timestamp (UTC); judged_at = now; author_is_bot = the boolean
 * column; url = message_url, else the Discord link from server_id / channel_id / message_id; body = filter_body when
 * present and non-empty, else content. jala builds the message it SENDS from the row it is about to insert through
 * this same mapping, so the Truck rebuilds an 'unfiltered' row's message byte for byte (only judged_at differs).
 */
export function filterInputFromCatchRow(row = {}, { judgedAt = new Date() } = {}) {
  return {
    source: "discord",
    server: row.serverName ?? null,
    channel: nonEmpty(row.parentChannelName) ?? row.channelName ?? null,
    thread_title: row.threadTitle ?? null,
    posted_at: timestampText(row.messageTimestamp),
    judged_at: timestampText(judgedAt),
    author_is_bot: typeof row.authorIsBot === "boolean" ? row.authorIsBot : null,
    url: nonEmpty(row.messageUrl) ?? discordMessageUrl(row.serverId, row.channelId, row.messageId),
    input: "text",
    body: nonEmpty(row.filterBody) ?? row.content ?? "",
  };
}
