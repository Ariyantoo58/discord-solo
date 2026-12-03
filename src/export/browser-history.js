import { setTimeout as wait } from "node:timers/promises";
import { ReaderError } from "../engine/reader.js";
import log from "../log.js";
import { withOperationDeadline } from "../util/deadline.js";

const historyLog = log.child("[export-history]");
const ID = /^\d{1,25}$/;
const ACCESS_CODES = new Set([50001, 50013, 10003]);
const THREAD_API_FALLBACK = Symbol("thread_api_fallback");
const initialBatch = (query) => !query.has("before") && !query.has("after");
export const HISTORY_SCROLL_WAIT_MS = 1_500;
export const HISTORY_RETRY_CODES = new Set([
  "history_no_progress", "history_timeout", "history_transport", "history_server_error", "history_invalid_response",
]);

export class BrowserExportHistory {
  constructor({ browser, reader, timeoutMs = 30_000 }) {
    this.browser = browser;
    this.reader = reader;
    this.timeoutMs = timeoutMs;
    this.lastBatch = null;
    this.previousGuildChannel = null;
  }

  close() {
    this.lastBatch = null;
    this.previousGuildChannel = null;
    return this.browser.closePage("export-history");
  }

  async collect(options) {
    if (options.checkpoint && BigInt(options.checkpoint) <= BigInt(options.floor)) return "done";
    if (options.messageLimit && options.checkpoint) return readApiHistory(this.reader, options);
    const result = await this._collectInBrowser(options);
    if (result === THREAD_API_FALLBACK) {
      historyLog.info("reading thread through the API", { channelId: options.channelId });
      return readApiHistory(this.reader, options);
    }
    if (typeof result === "object") return readApiHistory(this.reader, { ...options, ...result });
    return result;
  }

  async _collectInBrowser({ channelId, channelName, guildId, guildName, categoryId, forumParentId, isThread, messageRequest, checkpoint, floor, signal, onBatch, messageLimit, scrollAttempts = 4 }) {
    const thread = Boolean(isThread || forumParentId);
    if (thread && !guildId) throw new ReaderError("history_no_progress", { detail: "thread_guild_missing" });
    const page = await this.browser.getPage("export-history").catch(() => {
      throw new ReaderError("history_transport");
    });
    const origin = new URL(this.browser.origin).origin;
    const clickOnlyDm = !guildId && !messageRequest;
    const space = `/channels/${guildId || "@me"}`;
    const path = `${space}/${channelId}`;
    const startingLocation = new URL(page.url(), origin);
    const alreadyInSpace = inConversationSpace(startingLocation, origin, space);
    if (guildId && alreadyInSpace && startingLocation.pathname.startsWith(`${space}/`)) {
      const previousId = startingLocation.pathname.slice(space.length + 1).split("/")[0];
      if (previousId !== channelId && ID.test(previousId)) {
        this.previousGuildChannel = { page, space, path: `${space}/${previousId}` };
      }
    }
    const previous = this.previousGuildChannel;
    const previousPath = previous?.page === page && previous.space === space ? previous.path : null;
    const watch = new HistoryResponses({ page, reader: this.reader, origin, channelId, timeoutMs: this.timeoutMs, signal });
    const open = async (anchor = null) => {
      watch.clearBatches();
      const destination = anchor ? `${path}/${anchor}` : path;
      const response = await watch.read(
        initialBatch,
        () => clickOnlyDm
          ? openDirectMessage({ page, watch, origin, space, destination })
          : openConversation({
            page, watch, origin, space, destination, previousPath, categoryId, forumParentId, channelName, guildName,
            thread, allowNewView: !guildId,
          }),
      );
      if (response === THREAD_API_FALLBACK) return response;
      const location = new URL(page.url());
      const openedPath = cleanPath(location);
      if (location.origin !== origin || (openedPath !== path && openedPath !== destination)) {
        if (!inaccessible(response)) throw new ReaderError("history_invalid_response");
      }
      return response;
    };

    const remembered = this.lastBatch;
    this.lastBatch = null;
    const canContinueHere = checkpoint && remembered?.page === page && remembered.path === path &&
      startingLocation.origin === origin && cleanPath(startingLocation) === path && BigInt(remembered.oldest) >= BigInt(checkpoint);
    let keepTab = false;
    let stage = "opening";
    let batchSize = null;
    try {
      await watch.start();
      let first = canContinueHere ? remembered.response : null;
      if (checkpoint && !thread && !clickOnlyDm && (!guildId || !alreadyInSpace)) {
        try {
          first = await open(checkpoint);
          if (inaccessible(first)) return "no_access";
          if (!messagesOf(first, channelId).some((message) => message.id === checkpoint)) first = null;
        } catch (error) {
          if (error.code !== "history_timeout" && error.code !== "history_invalid_response") throw error;
        }
      }
      first ??= await open();
      if (first === THREAD_API_FALLBACK) {
        keepTab = true;
        return first;
      }
      let response = first;
      let before = null;
      for (;;) {
        if (inaccessible(response)) {
          keepTab = clickOnlyDm || Boolean(guildId && inConversationSpace(new URL(page.url(), origin), origin, space));
          return "no_access";
        }
        const messages = messagesOf(response, channelId);
        batchSize = messages.length;
        if (messageLimit) {
          keepTab = true;
          // Opening at the unread marker can return a page around an old message.
          if (response.around) return { checkpoint: null };
          const newest = newestMessages(messages, messageLimit);
          const oldest = newest.at(-1)?.id ?? null;
          const enough = await onBatch(newest, oldest) === false || newest.length >= messageLimit;
          if (enough || !oldest || (forumParentId && oldest === channelId)) return "done";
          return { checkpoint: oldest, messageLimit: messageLimit - newest.length };
        }
        const oldest = oldestMessageId(messages);
        if (!oldest) {
          if (before && response.before !== before) throw new ReaderError("history_invalid_response");
          break;
        }
        if (before && BigInt(oldest) >= BigInt(before)) throw new ReaderError("history_no_progress");
        if (await onBatch(messages, oldest) === false) break;
        if (clickOnlyDm || guildId) this.lastBatch = { page, path, oldest, response };
        // A forum post starts with the message that created its thread, which shares the thread ID.
        if (BigInt(oldest) <= BigInt(floor) || (forumParentId && oldest === channelId)) break;
        before = oldest;
        stage = "scrolling";
        const requestCount = watch.historyRequests;
        const shortPage = response.shortHistoryPage;
        response = await watch.read((query) => {
          const cursor = query.get("before");
          return cursor && ID.test(cursor) && BigInt(cursor) >= BigInt(before);
        }, async () => {
          await waitForRenderedBatch(page, channelId, messages, watch.timeoutMs);
          if (watch.historyRequests !== requestCount) return;
          for (let attempt = 0; attempt < scrollAttempts; attempt += 1) {
            const scroll = await scrollHistory(page, channelId, { wheel: attempt > 0 });
            if (scroll === "start") return "start";
            if (scroll === "missing") throw new ReaderError("history_no_progress");
            await wait(Math.min(HISTORY_SCROLL_WAIT_MS, Math.floor(watch.timeoutMs / 6)), undefined, { signal: watch.signal });
            if (watch.historyRequests !== requestCount) return;
            if (shortPage && await scrollHistory(page, channelId, { oldestId: oldest }) === "start" &&
                watch.historyRequests === requestCount) return "start";
          }
        });
        if (!response) break;
      }
      if (watch.failure) throw watch.failure;
      keepTab = true;
      this.lastBatch = null;
      return "done";
    } catch (error) {
      // A local retry can click again in the same loaded view.
      keepTab = (clickOnlyDm || Boolean(guildId && alreadyInSpace)) && !page.isClosed() && HISTORY_RETRY_CODES.has(error.code);
      if (error.code === "history_timeout") {
        historyLog.warn("Discord Web history timed out", { stage, batchSize, requests: watch.historyRequests, olderRequests: watch.olderRequests });
      }
      throw error;
    } finally {
      watch.stop();
      // Close before removing the guard after an error: the client may have queued a retry.
      if (!keepTab) await this.close().catch(() => {});
      await watch.detach();
    }
  }
}

const DM_SIDEBAR = '[data-list-id^="private-channels"]:visible';
const GUILD_SIDEBAR = ':is(#channels, [data-list-id="channels"], [data-list-id^="channels-"]):visible';
const conversationLinks = ':is(nav, [role="navigation"], #channels, [data-list-id="channels"], [data-list-id^="channels-"], [data-list-id^="private-channels"], [data-thread-id], [data-list-id^="forum-channel-list"])';
const cleanPath = (location) => location.pathname.replace(/\/+$/, "");

function inConversationSpace(location, origin, space) {
  const path = cleanPath(location);
  return location.origin === origin && (path === space || path.startsWith(`${space}/`));
}

function conversationLink(page, origin, path) {
  const hrefs = [path, origin + path].flatMap((href) => [
    `[href="${href}"]`, `[href="${href}/"]`, `[href^="${href}?"]`, `[href^="${href}#"]`,
  ]);
  return page.locator(
    `a:is(${conversationLinks} a, [data-list-item-id^="channels___"], [data-list-item-id^="private-channels___"], [data-thread-id])` +
    `:is(${hrefs.join(",")}):not([target="_blank"], [id^="chat-messages-"] *):visible`,
  ).first();
}

async function waitForSidebarLink(link, timeout) {
  try {
    await link.waitFor({ state: "visible", timeout });
    return true;
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    return false;
  }
}

async function revealDirectMessageLink(page, link, watch, timeout) {
  if (await waitForSidebarLink(link, Math.min(1_200, timeout))) return true;
  const sidebar = page.locator(DM_SIDEBAR).first();
  if (!await waitForSidebarLink(sidebar, Math.min(2_500, timeout))) return false;
  if (await link.count()) return true;
  const deadline = Date.now() + timeout;
  let toTop = true;
  while (Date.now() < deadline && !watch.failure) {
    const moved = await sidebar.evaluate((list, reset) => {
      let scroller = list;
      while (scroller && scroller !== document.body) {
        if (scroller.clientHeight > 0 && scroller.scrollHeight > scroller.clientHeight + 2 &&
            /^(auto|scroll|overlay)$/.test(getComputedStyle(scroller).overflowY)) break;
        scroller = scroller.parentElement;
      }
      if (!scroller || scroller === document.body) return false;
      const bottom = scroller.scrollHeight - scroller.clientHeight;
      if (!reset && scroller.scrollTop >= bottom - 2) return false;
      const next = reset ? 0 : scroller.scrollTop + Math.max(1, scroller.clientHeight * 0.8);
      scroller.scrollTo({ top: next, behavior: "instant" });
      return true;
    }, toTop, { timeout: Math.max(1, deadline - Date.now()) });
    if (!moved) break;
    if (await waitForSidebarLink(link, Math.min(300, Math.max(1, deadline - Date.now())))) return true;
    toTop = false;
  }
  return await link.count() > 0;
}

async function openDirectMessage({ page, watch, origin, space, destination }) {
  const current = new URL(page.url(), origin);
  const timeout = Math.min(10_000, watch.timeoutMs);
  if (!inConversationSpace(current, origin, space)) {
    await page.goto(origin + space, { waitUntil: "domcontentloaded", timeout: watch.timeoutMs });
  } else if (cleanPath(current) === destination) {
    await conversationLink(page, origin, space).click({ timeout });
    await page.waitForURL((url) => url.origin === origin && cleanPath(url) === space, { timeout });
  }
  if (watch.failure) throw watch.failure;
  const link = conversationLink(page, origin, destination);
  const found = await revealDirectMessageLink(page, link, watch, timeout);
  if (found && await clickConversation(link, timeout)) return;
  if (watch.failure) throw watch.failure;
  historyLog.info("opening DM directly after sidebar attempt", { channelId: destination.split("/").at(-1), sidebarLinkFound: found });
  await page.goto(origin + destination, { waitUntil: "domcontentloaded", timeout: watch.timeoutMs });
}

async function clickConversation(link, timeout) {
  try {
    await link.click({ timeout });
    return true;
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    return false;
  }
}

async function clickQuickSwitcherChannel({ page, origin, destination, channelName, guildName, timeout }) {
  const search = page.locator('input[aria-controls^="quick-switcher"], input[aria-controls*="quickswitcher"], [class*="quickswitcher"] input').first();
  const option = page.locator('[role="option"][id^="quick-switcher-"]:visible')
    .filter({ has: page.getByText(channelName, { exact: true }) })
    .filter({ has: page.getByText(guildName, { exact: true }) });
  await page.keyboard.press("Control+k");
  try {
    if (!await waitForSidebarLink(search, Math.min(2_500, timeout))) return false;
    await search.fill(`#${channelName}`, { timeout });
    if (!await waitForSidebarLink(option.first(), timeout) || await option.count() !== 1) return false;
    if (!await clickConversation(option, timeout)) return false;
    await page.waitForURL((url) => url.origin === origin && cleanPath(url) === destination, { timeout });
    return true;
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    return false;
  } finally {
    if (await search.isVisible().catch(() => false)) await page.keyboard.press("Escape").catch(() => {});
  }
}

async function prepareThreadApi({ page, watch, origin, space }) {
  if (!inConversationSpace(new URL(page.url(), origin), origin, space)) {
    await page.goto(origin + space, { waitUntil: "domcontentloaded", timeout: watch.timeoutMs });
  }
  await page.locator(GUILD_SIDEBAR).first().waitFor({ state: "visible", timeout: watch.timeoutMs });
  if (!inConversationSpace(new URL(page.url(), origin), origin, space)) {
    throw new ReaderError("history_no_progress", { detail: "guild_view_unavailable" });
  }
  return THREAD_API_FALLBACK;
}

async function openConversation({ page, watch, origin, space, destination, previousPath, categoryId, forumParentId, thread, allowNewView, channelName, guildName }) {
  const current = new URL(page.url(), origin);
  const navigate = () => page.goto(origin + destination, { waitUntil: "domcontentloaded", timeout: watch.timeoutMs });
  if (!inConversationSpace(current, origin, space)) {
    return thread ? prepareThreadApi({ page, watch, origin, space }) : navigate();
  }

  const timeout = Math.min(6_500, watch.timeoutMs);
  const linkTimeout = Math.min(1_200, timeout);
  if (cleanPath(current) === destination && previousPath && previousPath !== destination) {
    const previous = conversationLink(page, origin, previousPath);
    if (await previous.count() && await clickConversation(previous, timeout)) {
      await page.waitForURL((url) => url.origin === origin && cleanPath(url) === previousPath, { timeout });
    }
  }

  const link = conversationLink(page, origin, destination);
  const category = categoryId && page.locator(
    `:is([data-list-item-id="channels___${categoryId}"], [data-channel-id="${categoryId}"])[aria-expanded="false"]:visible`,
  ).first();
  const candidate = category ? link.or(category).first() : link;
  if (allowNewView) await revealDirectMessageLink(page, candidate, watch, timeout);
  else await waitForSidebarLink(candidate, linkTimeout);
  let found = await link.count() > 0;
  if (!found && category && await category.count() && await clickConversation(category, timeout)) {
    found = await waitForSidebarLink(link, timeout);
  }
  if (!found && forumParentId && cleanPath(new URL(page.url(), origin)) !== `${space}/${forumParentId}`) {
    const parent = conversationLink(page, origin, `${space}/${forumParentId}`);
    if (await waitForSidebarLink(parent, linkTimeout) && await clickConversation(parent, timeout)) {
      found = await waitForSidebarLink(link, timeout);
    }
  }
  if (watch.failure) throw watch.failure;
  // HistoryResponses waits for the native response after the click, including queued reader requests.
  if (found && await clickConversation(link, timeout)) return;
  if (watch.failure) throw watch.failure;
  if (thread) return prepareThreadApi({ page, watch, origin, space });
  if (allowNewView) return navigate();
  if (channelName && guildName && await clickQuickSwitcherChannel({ page, origin, destination, channelName, guildName, timeout })) {
    historyLog.info("opened server channel through quick switcher", { channelId: destination.split("/").at(-1) });
    return;
  }
  if (watch.failure) throw watch.failure;
  throw new ReaderError("history_no_progress", { detail: "guild_sidebar_link" });
}

const inaccessible = ({ status, discordCode }) => status === 403 || (status === 404 && discordCode !== 10008) || ACCESS_CODES.has(discordCode);

function messagesOf(response, channelId) {
  if (response.status !== 200 || !Array.isArray(response.data) ||
    !response.data.every((message) => typeof message?.id === "string" && ID.test(message.id) && message.channel_id === channelId)) {
    throw new ReaderError("history_invalid_response");
  }
  return response.data;
}

function oldestMessageId(messages) {
  return messages.length ? messages.reduce((id, message) => BigInt(message.id) < BigInt(id) ? message.id : id, messages[0].id) : null;
}

function newestMessages(messages, limit) {
  return [...new Map(messages.map((message) => [message.id, message])).values()]
    .sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1).slice(0, limit);
}

async function readApiHistory(reader, { channelId, forumParentId, checkpoint, floor, signal, onBatch, messageLimit }) {
  let before = checkpoint;
  let remaining = messageLimit;
  for (;;) {
    const response = await reader.get(`/channels/${channelId}/messages`, { limit: remaining ?? 50, before }, { signal, budget: "export" });
    if (inaccessible(response)) return "no_access";
    const page = messagesOf(response, channelId);
    // A non-empty page must advance the cursor, even if the response repeats a message at the boundary.
    const messages = before ? page.filter(({ id }) => BigInt(id) < BigInt(before)) : page;
    if (!messages.length) {
      if (page.length) throw new ReaderError("history_no_progress");
      return "done";
    }
    const selected = remaining ? newestMessages(messages, remaining) : messages;
    const oldest = oldestMessageId(selected);
    if (await onBatch(selected, oldest) === false) return "done";
    if (remaining) {
      remaining -= selected.length;
      if (!remaining) return "done";
    }
    if (BigInt(oldest) <= BigInt(floor) || (forumParentId && oldest === channelId)) return "done";
    before = oldest;
  }
}

class HistoryResponses {
  constructor({ page, reader, origin, channelId, timeoutMs, signal }) {
    Object.assign(this, { page, reader, timeoutMs });
    this.controller = new AbortController();
    this.signal = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    const endpoint = new RegExp(`^/api/v\\d+/channels/${channelId}(?:/messages)?$`);
    this.matches = (url) => url.origin === origin && endpoint.test(url.pathname);
    this.batches = [];
    this.historyRequests = 0;
    this.olderRequests = 0;
    this.requestsInFlight = 0;
    this.pending = null;
    this.failure = null;
    this.navigation = (frame) => {
      const location = new URL(frame.url());
      if (frame === page.mainFrame() && location.origin === origin && /^\/login(?:\/|$)/.test(location.pathname)) {
        reader.onUnauthorized?.();
        this.fail(new ReaderError("unauthorized"));
      }
    };
    this.closed = () => this.fail(new ReaderError("history_transport"));
    this.route = async (route) => {
      const request = route.request();
      if (request.method() !== "GET") return route.continue().catch(() => {});
      const url = new URL(request.url());
      const historyRequest = url.pathname.endsWith("/messages");
      if (historyRequest) {
        this.historyRequests += 1;
        if (url.searchParams.has("before")) this.olderRequests += 1;
      }
      this.requestsInFlight += 1;
      this.pending?.resetDeadline();
      try {
        if (this.failure || this.signal.aborted) return await route.abort();
        const response = await reader.browserHistoryRequest(url.pathname, () => withOperationDeadline(async () => {
          if (this.failure || this.signal.aborted) throw this.failure || new ReaderError("aborted");
          const waiting = request.response();
          waiting.catch(() => {});
          await route.continue();
          const received = await waiting;
          if (!received) throw new ReaderError("history_transport");
          return { status: received.status(), text: await received.text(), headers: received.headers() };
        }, { timeoutMs, label: "history_response" }), { signal: this.signal });
        if (historyRequest) {
          const limit = Number(url.searchParams.get("limit") ?? 50);
          response.before = url.searchParams.get("before");
          response.around = url.searchParams.get("around");
          response.shortHistoryPage = response.status === 200 && Number.isInteger(limit) && limit > 0 && limit <= 100 &&
            !url.searchParams.has("around") && !url.searchParams.has("after") && Array.isArray(response.data) && response.data.length < limit;
        }
        if (historyRequest || inaccessible(response)) this.offer(url.searchParams, response);
      } catch (error) {
        this.fail(error instanceof ReaderError ? error : new ReaderError("history_transport"));
        await route.abort().catch(() => {});
      } finally {
        this.requestsInFlight -= 1;
        this.pending?.resetDeadline();
      }
    };
    this.aborted = () => this.fail(new ReaderError("aborted"));
  }

  async start() {
    await this.page.route(this.matches, this.route).catch(() => {
      throw new ReaderError("history_transport");
    });
    this.page.on("framenavigated", this.navigation);
    this.page.on("close", this.closed);
    this.signal.addEventListener("abort", this.aborted, { once: true });
    if (this.signal.aborted) this.aborted();
  }

  clearBatches() {
    this.batches.length = 0;
  }

  offer(query, response) {
    if (this.pending && !this.pending.resolved && (inaccessible(response) || this.pending.accepts(query))) {
      this.pending.resolved = true;
      this.pending.resolve(response);
      return;
    }
    this.batches.push({ query, response });
    if (this.batches.length > 8) this.batches.shift();
  }

  fail(error) {
    this.failure ??= error;
    this.pending?.reject(this.failure);
  }

  async read(accepts, trigger) {
    if (this.failure) throw this.failure;
    const cachedIndex = this.batches.findIndex(({ query }) => accepts(query));
    if (cachedIndex >= 0) return this.batches.splice(cachedIndex, 1)[0].response;
    const { promise: batch, resolve } = Promise.withResolvers();
    const { promise: interrupted, reject } = Promise.withResolvers();
    let timer;
    // A routed request can wait at the shared reader. The network deadline starts when the reader sends it.
    const resetDeadline = () => {
      clearTimeout(timer);
      if (this.requestsInFlight === 0 && this.timeoutMs > 0) {
        timer = setTimeout(() => reject(new ReaderError("history_timeout")), this.timeoutMs);
        timer.unref?.();
      }
    };
    this.pending = { resolve, reject, accepts, resetDeadline };
    resetDeadline();
    try {
      const action = Promise.resolve().then(trigger).then((result) => {
        if (result === "start") resolve(null);
        if (result === THREAD_API_FALLBACK) resolve(result);
        return batch;
      });
      const response = await Promise.race([action, interrupted]);
      if (this.failure) throw this.failure;
      return response;
    } catch (error) {
      if (error instanceof ReaderError) throw error;
      throw new ReaderError(error.name === "TimeoutError" ? "history_timeout" : "history_transport");
    } finally {
      clearTimeout(timer);
      this.pending = null;
    }
  }

  stop() {
    this.controller.abort();
  }

  async detach() {
    this.page.off("framenavigated", this.navigation);
    this.page.off("close", this.closed);
    this.signal.removeEventListener("abort", this.aborted);
    await this.page.unroute(this.matches, this.route).catch(() => {});
  }
}

async function waitForRenderedBatch(page, channelId, messages, timeoutMs) {
  const ids = messages.map(({ id }) => id);
  const rendered = await page.waitForFunction(({ channel, ids: messageIds }) => messageIds.some((id) => {
    const row = document.getElementById(`chat-messages-${channel}-${id}`) || document.getElementById(`message-content-${id}`) ||
      document.querySelector(`[data-list-item-id^="chat-messages___"][data-list-item-id$="-${id}"]`);
    return row?.getClientRects().length > 0;
  }), { channel: channelId, ids }, { timeout: Math.min(8_000, timeoutMs) });
  await rendered.dispose();
}

/** Locate the scrollable parent of the actual chat list, rather than the server or channel sidebar. */
async function scrollHistory(page, channelId, { oldestId, wheel = false } = {}) {
  const result = await page.evaluate(({ id, oldest, useWheel }) => {
    const message = document.querySelector(`[id^="chat-messages-${id}-"]`);
    const list = message?.closest('[data-list-id="chat-messages"], ol, [role="log"]') ||
      document.querySelector('[data-list-id="chat-messages"], #chat-messages, [role="log"]');
    if (!list) return "missing";
    let fallback = null;
    let viewport = null;
    for (let ancestor = list; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
      if (!ancestor.clientHeight || !/^(auto|scroll|overlay)$/.test(getComputedStyle(ancestor).overflowY)) continue;
      fallback ??= ancestor;
      if (ancestor.scrollHeight > ancestor.clientHeight + 2) {
        viewport = ancestor;
        break;
      }
    }
    const node = viewport || fallback;
    if (node) {
      const start = getComputedStyle(node).flexDirection === "column-reverse" ? node.clientHeight - node.scrollHeight : 0;
      if (oldest) {
        const row = document.getElementById(`chat-messages-${id}-${oldest}`) || document.getElementById(`message-content-${oldest}`) ||
          node.querySelector(`[data-list-item-id^="chat-messages___"][data-list-item-id$="-${oldest}"]`);
        if (!row || !node.contains(row) || !row.getClientRects().length || Math.abs(node.scrollTop - start) > 2) return "missing";
        const visible = node.getBoundingClientRect();
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > visible.top && bounds.top < visible.bottom ? "start" : "missing";
      }
      const messageContent = '[id^="chat-messages-"], [data-list-item-id^="chat-messages___"], [id^="message-content-"]';
      const inHistoryUi = (element) => element && !element.closest(messageContent) && element.getClientRects().length;
      const markers = node.querySelectorAll('[data-history-start], [class*="beginning" i]');
      if (Array.from(markers).some(inHistoryUi)) return "start";
      // The DM introduction can be plain text in a div or span, outside the rendered message rows.
      // Discord localizes this empty-history banner according to the connected account's language.
      const introduction = /^(?:welcome to #|this is the (?:very )?(?:start|beginning) of|selamat datang di #|ini (?:adalah )?(?:awal|permulaan))/i;
      const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, (child) => (
        introduction.test(child.textContent.trim()) && inHistoryUi(child.parentElement) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
      ));
      if (text.nextNode()) return "start";
      if (useWheel) {
        const visible = node.getBoundingClientRect();
        const left = Math.max(0, visible.left);
        const top = Math.max(0, visible.top);
        const right = Math.min(innerWidth, visible.right);
        const bottom = Math.min(innerHeight, visible.bottom);
        if (left < right && top < bottom) return { x: (left + right) / 2, y: (top + bottom) / 2 };
      }
      if (Math.abs(node.scrollTop - start) <= 1) node.dispatchEvent(new Event("scroll"));
      else node.scrollTop = start;
      return "scroll";
    }
    return "missing";
  }, { id: channelId, oldest: oldestId, useWheel: wheel }).catch(() => {
    throw new ReaderError("history_transport");
  });
  if (typeof result === "string") return result;
  await page.mouse.move(result.x, result.y);
  await page.mouse.wheel(0, -2_000);
  return "scroll";
}
