import { setTimeout as wait } from "node:timers/promises";
import { withOperationDeadline } from "../util/deadline.js";
import { ReaderError } from "./reader.js";

export const ID = /^\d{1,25}$/;
const ACCESS_CODES = new Set([50001, 50013, 10003]);
const FORUM_STARTER_PAGE = "forum-starter";
const FORUM_STARTER_TIMEOUT_MS = 20_000;
const FORUM_STARTER_PAGE_LIMIT = 4;
export const THREAD_API_FALLBACK = Symbol("thread_api_fallback");
export const initialBatch = (query) => !query.has("before") && !query.has("after");
export const HISTORY_SCROLL_WAIT_MS = 1_500;

export const inaccessible = ({ status, discordCode }) => status === 403 || (status === 404 && discordCode !== 10008) || ACCESS_CODES.has(discordCode);

export function messagesOf(response, channelId) {
  if (response.status !== 200 || !Array.isArray(response.data) ||
    !response.data.every((message) => typeof message?.id === "string" && ID.test(message.id) && message.channel_id === channelId)) {
    throw new ReaderError("history_invalid_response");
  }
  return response.data;
}

export function oldestMessageId(messages) {
  return messages.length ? messages.reduce((id, message) => BigInt(message.id) < BigInt(id) ? message.id : id, messages[0].id) : null;
}

export class HistoryResponses {
  constructor({ page, reader, origin, channelId, timeoutMs, signal, budget = "export", onRead, historyRequestLimit = Infinity }) {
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
        if (this.historyRequests >= historyRequestLimit) return route.abort().catch(() => {});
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
          onRead?.();
          await route.continue();
          const received = await waiting;
          if (!received) throw new ReaderError("history_transport");
          return { status: received.status(), text: await received.text(), headers: received.headers() };
        }, { timeoutMs, label: "history_response" }), { signal: this.signal, budget });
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

export function readOlderHistory({ page, watch, channelId, messages, oldest, shortPage, scrollAttempts = 4 }) {
  const requestCount = watch.historyRequests;
  return watch.read((query) => {
    const cursor = query.get("before");
    return cursor && ID.test(cursor) && BigInt(cursor) >= BigInt(oldest);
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
}

/** Read the opener from Discord Web's own requests in an isolated, temporary tab. */
export async function readForumStarterInBrowser({ browser, reader, guildId, threadId, signal, onRead, timeoutMs = FORUM_STARTER_TIMEOUT_MS }) {
  if (!ID.test(guildId ?? "") || !ID.test(threadId ?? "")) throw new ReaderError("history_invalid_response");
  const deadline = AbortSignal.timeout(timeoutMs);
  const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const origin = new URL(browser.origin).origin;
  const path = `/channels/${guildId}/${threadId}`;
  let page;
  let watch;
  try {
    if (readSignal.aborted) throw new ReaderError("aborted");
    page = await browser.getPage(FORUM_STARTER_PAGE);
    watch = new HistoryResponses({
      page, reader, origin, channelId: threadId, timeoutMs, signal: readSignal,
      budget: "monitor", onRead, historyRequestLimit: FORUM_STARTER_PAGE_LIMIT,
    });
    await watch.start();
    let response = await watch.read(initialBatch, () => page.goto(origin + path, {
      waitUntil: "domcontentloaded", timeout: Math.min(15_000, timeoutMs),
    }));
    let previousOldest = null;
    let pages = 0;
    while (response) {
      if (inaccessible(response)) return { status: "no_access", pages };
      const location = new URL(page.url());
      if (location.origin !== origin || location.pathname.replace(/\/+$/, "") !== path) throw new ReaderError("history_invalid_response");
      const messages = messagesOf(response, threadId);
      pages += 1;
      const message = messages.find(({ id }) => id === threadId);
      if (message) return { status: "found", message, pages };
      const oldest = oldestMessageId(messages);
      if (!oldest || (previousOldest && BigInt(oldest) >= BigInt(previousOldest)) ||
          watch.historyRequests >= FORUM_STARTER_PAGE_LIMIT || pages >= FORUM_STARTER_PAGE_LIMIT) break;
      previousOldest = oldest;
      response = await readOlderHistory({ page, watch, channelId: threadId, messages, oldest, shortPage: response.shortHistoryPage });
    }
    return { status: "missing", pages };
  } catch (error) {
    if (signal?.aborted) throw new ReaderError("aborted");
    if (deadline.aborted && (error?.code === "aborted" || !(error instanceof ReaderError))) throw new ReaderError("history_timeout");
    if (error instanceof ReaderError) throw error;
    throw new ReaderError("history_transport");
  } finally {
    watch?.stop();
    if (page) await browser.closePage(FORUM_STARTER_PAGE).catch(() => {});
    await watch?.detach();
  }
}
