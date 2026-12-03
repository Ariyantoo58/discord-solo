import { HistoryResponses, ID, inaccessible, initialBatch, messagesOf, oldestMessageId, readOlderHistory, THREAD_API_FALLBACK } from "../engine/browser-history.js";
import { ReaderError } from "../engine/reader.js";
import log from "../log.js";
export { HISTORY_SCROLL_WAIT_MS } from "../engine/browser-history.js";

const historyLog = log.child("[export-history]");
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
        response = await readOlderHistory({ page, watch, channelId, messages, oldest, shortPage: response.shortHistoryPage, scrollAttempts });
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
