// Vendored from discord-servers @ 6fb48947: src/services/discord/opportunity-input.js; only the import paths changed.
import crypto from "node:crypto";
import { sanitizeDbString } from "../util/db-safe-string.js";
import { FILTER_BODY_MAX_CODE_POINTS, toFilterBody } from "./lead-filter-message.js";

/**
 * The lead catcher's view of ONE post, built the same way on every catcher path (the live MESSAGE_CREATE, the forum
 * THREAD_CREATE, scan-history, the admin re-scan, the retry job, the in-app sweeper, the manual re-check), so one
 * post always reaches the filter as the same input, whichever path judges it.
 *
 * Why this exists (2026-11-18): the live path handed the AI `content` only. A bot-posted job (Unreal Source's job
 * boards: the whole job sits in an EMBED, the message text is "Posted by <@id>") reached the AI as those 31-32
 * characters; forum titles were never sent; a post with no text (only an embed / a forward / files) was skipped as
 * "empty_content" without any verdict.
 *
 * Contract v2 with the Truck (2026-11-19, user_message_template.md): the BODY is the post's text as the filter should
 * judge it = the message text + the embeds' titles / descriptions / fields + the forwarded text + the attachment file
 * names, in that order, joined with blank lines; NUL removed, trimmed, cut to 6,000 code points (toFilterBody). No
 * labels, no replied-to message, no cut marker. A forum post's title is NOT in the body: it is the message's
 * thread_title line (lead-filter-message.js builds the message).
 *
 * Pure: no I/O. `buildOpportunityInput(post)` takes a post normalised by `postFromGateway` / `postFromStoredMessage`.
 */

/** @deprecated name kept for callers: the body's cap, in code points (contract v2). */
export const OPPORTUNITY_INPUT_MAX_CHARS = FILTER_BODY_MAX_CODE_POINTS;
const CENSORED_TEXT = "*********";

// Discord message types that carry a post written by a user or a bot (0 default, 19 reply, 20 slash command,
// 23 context-menu command). Every other type is a system line ("started a thread", pins, joins, boosts, ...).
const CONTENT_MESSAGE_TYPES = new Set([0, 19, 20, 23]);

// Zero-width characters (bots use U+200B for "empty" embed field names / values): not text.
const ZERO_WIDTH = /[​-‍⁠﻿]/g;

/** One piece of a post: storable (no NUL, no lone surrogate), zero-width characters removed, trimmed. */
export const cleanPiece = (value) =>
  typeof value === "string" ? sanitizeDbString(value).replace(ZERO_WIDTH, "").trim() : "";

const parseJsonish = (value) => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

const asArray = (value) => {
  const parsed = parseJsonish(value);
  return Array.isArray(parsed) ? parsed : [];
};

/** True for a post a user or a bot wrote; false for a Discord system line. An unknown type counts as a post. */
export const isContentMessageType = (type) =>
  type === null || type === undefined || !Number.isFinite(Number(type)) || CONTENT_MESSAGE_TYPES.has(Number(type));

/**
 * The pieces of Discord embeds, in order: each embed's title, its description, its fields ("name: value" lines, one
 * block per embed). Author names and footers are not part of the body (contract v2).
 */
export function embedPieces(embeds) {
  const pieces = [];
  for (const embed of asArray(embeds)) {
    if (!embed || typeof embed !== "object") continue;
    const title = cleanPiece(embed.title);
    const description = cleanPiece(embed.description);
    if (title) pieces.push(title);
    if (description) pieces.push(description);
    const lines = [];
    for (const field of Array.isArray(embed.fields) ? embed.fields : []) {
      const name = cleanPiece(field?.name);
      const value = cleanPiece(field?.value);
      if (name && value) lines.push(`${name}: ${value}`);
      else if (name || value) lines.push(name || value);
    }
    if (lines.length) pieces.push(lines.join("\n"));
  }
  return pieces;
}

/** File names of a message's attachments (Discord `filename`, stored `name` / `fileName`). */
export function attachmentNames(attachments) {
  const names = [];
  for (const att of asArray(attachments)) {
    if (!att || typeof att !== "object") continue;
    const name = cleanPiece(att.filename ?? att.name ?? att.fileName ?? att.originalName ?? "");
    if (name) names.push(name);
  }
  return names;
}

const snapshotMessages = (messageSnapshots) => {
  const messages = [];
  for (const snap of asArray(messageSnapshots)) {
    const message = snap?.message && typeof snap.message === "object" ? snap.message : snap;
    if (message && typeof message === "object") messages.push(message);
  }
  return messages;
};

/** Forwarded messages (Discord `message_snapshots`): their text and their embeds' pieces, in order. */
export function forwardPieces(messageSnapshots) {
  const pieces = [];
  for (const message of snapshotMessages(messageSnapshots)) {
    const text = cleanPiece(message.content ?? message.contentText);
    if (text) pieces.push(text);
    pieces.push(...embedPieces(message.embeds));
  }
  return pieces;
}

/**
 * Discord says who wrote a message: author.bot = true for a bot, absent for a person; a webhook post (webhook_id) is
 * a bot's. Returns true / false, or null when the message carries no author (unknown).
 */
export function discordAuthorIsBot(message) {
  if (!message || typeof message !== "object") return null;
  if (message.webhook_id) return true;
  if (!message.author || typeof message.author !== "object") return null;
  return message.author.bot === true;
}

const isCensoredStatus = (status) => status !== undefined && status !== null && status !== "approved";
const booleanOrNull = (value) => (typeof value === "boolean" ? value : null);

/**
 * A post from a gateway / broadcast payload (MESSAGE_CREATE broadcast, a THREAD_CREATE's synced starter) or from
 * the catcher's `messageData` (which carries the same fields under their camelCase names).
 */
export function postFromGateway(payload = {}, extra = {}) {
  return {
    censored: isCensoredStatus(payload.aiFilterStatus),
    content: payload.content ?? payload.contentText ?? null,
    embeds: payload.embeds ?? null,
    messageSnapshots: payload.message_snapshots ?? payload.messageSnapshots ?? null,
    attachments: payload.attachments ?? null,
    authorId: payload.author?.id ?? payload.authorId ?? null,
    authorIsBot: booleanOrNull(extra.authorIsBot ?? payload.authorIsBot ?? discordAuthorIsBot(payload)),
    type: payload.type ?? null,
    threadTitle: extra.threadTitle ?? payload.threadTitle ?? null,
    isThreadStarter: Boolean(extra.isThreadStarter ?? payload.isThreadStarter),
  };
}

/** A post from a stored `messages` row (scan-history, re-scan, the retry job): who wrote it is not stored. */
export function postFromStoredMessage(row = {}, extra = {}) {
  return {
    censored: isCensoredStatus(row.aiFilterStatus),
    content: row.contentText ?? null,
    embeds: row.embeds ?? null,
    messageSnapshots: row.messageSnapshots ?? null,
    attachments: row.attachments ?? null,
    authorId: row.authorId ?? null,
    authorIsBot: booleanOrNull(extra.authorIsBot),
    type: row.type ?? null,
    threadTitle: extra.threadTitle ?? null,
    isThreadStarter: Boolean(extra.isThreadStarter),
  };
}

const sha1 = (text) => crypto.createHash("sha1").update(text, "utf8").digest("hex");
const codePoints = (text) => {
  let n = 0;
  for (const _ of text) n++;
  return n;
};

/**
 * The filter's view of one post (contract v2):
 *   body         the BODY line block of the message (see above); a fixed point of the formatter's cleaning
 *   threadTitle  a forum post's title (its thread_title line), else null; replies never get the thread's title
 *   authorIsBot  true / false / null (unknown)
 *   keywordText  title + body (the optional keyword gate reads it)
 *   contentSha1  the reuse key: same title, same bot flag, same body (null for an empty post)
 *   isEmpty      no body and no title: nothing to judge
 *   censored     its chat's money filter has not cleared it ("pending" / "unchecked"): the body is the censored text
 *                only (nothing that could carry the raw text rides along), and the catcher never judges it, never
 *                inserts it and never hands it to the truck: it waits for the money filter (opportunity-service.js)
 */
export function buildOpportunityInput(post = {}) {
  const threadTitle = post.isThreadStarter ? cleanPiece(post.threadTitle) || null : null;
  const censored = post.censored === true;
  const text = cleanPiece(post.content);
  const own = censored ? (text ? CENSORED_TEXT : "") : text;
  const embeds = censored ? [] : embedPieces(post.embeds);
  const forwards = censored ? [] : forwardPieces(post.messageSnapshots);
  const files = censored
    ? []
    : [
        ...attachmentNames(post.attachments),
        ...snapshotMessages(post.messageSnapshots).flatMap((message) => attachmentNames(message.attachments)),
      ];

  const pieces = [own, ...embeds, ...forwards, files.join("\n")].filter(Boolean);
  const joined = pieces.join("\n\n");
  const body = toFilterBody(joined);
  const authorIsBot = booleanOrNull(post.authorIsBot);
  const isEmpty = !body && !threadTitle;

  return {
    body,
    threadTitle,
    authorIsBot,
    censored,
    keywordText: [threadTitle, body].filter(Boolean).join("\n"),
    chars: codePoints(body),
    truncated: codePoints(joined.trim()) > FILTER_BODY_MAX_CODE_POINTS,
    isEmpty,
    contentSha1: isEmpty ? null : sha1(JSON.stringify([threadTitle, authorIsBot, body])),
    flags: {
      hadText: Boolean(own),
      hadEmbed: embeds.length > 0,
      hadTitle: Boolean(threadTitle),
      hadForward: forwards.length > 0,
      hadFiles: files.length > 0,
    },
  };
}

const toDate = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(typeof value === "bigint" ? Number(value) : value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** A post's time from its own fields, else from its Discord snowflake id. */
export function postTimeOf({ timestampMs, timestamp, id } = {}) {
  const fromMs = toDate(timestampMs !== null && timestampMs !== undefined ? Number(timestampMs) : null);
  if (fromMs) return fromMs;
  const fromTs = toDate(timestamp);
  if (fromTs) return fromTs;
  if (typeof id === "string" && /^\d{15,25}$/.test(id)) {
    return new Date(Number((BigInt(id) >> 22n) + 1420070400000n));
  }
  return null;
}

/** The moment 2 calendar months before `now` (the SOP's "older than 2 months" line). */
export const twoMonthsBefore = (now = new Date()) => {
  const limit = new Date(now.getTime());
  limit.setUTCMonth(limit.getUTCMonth() - 2);
  return limit;
};

/** The SOP's age rule: posted more than 2 calendar months before `now`. */
export const olderThanTwoMonths = (postAt, now = new Date()) => postAt.getTime() < twoMonthsBefore(now).getTime();

// A THREAD_CREATE of a thread created in the last 6 hours (Discord also sends THREAD_CREATE when an account is added to
// an older thread, with `newly_created` false): only such a thread can be a NEW forum post for the lead catcher.
const RECENT_THREAD_MS = 6 * 60 * 60 * 1000;

export function isRecentThreadCreate(data = {}, now = Date.now()) {
  if (data?.newly_created === false) return false;
  const created = postTimeOf({ id: `${data?.id ?? ""}` });
  if (!created) return false;
  return now - created.getTime() < RECENT_THREAD_MS && created.getTime() <= now + 60000;
}
