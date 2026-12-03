# How Discord forum posts reach the dashboard in real time

## From Discord to the dashboard

Discord forum posts are threads. When someone creates a post, `THREAD_CREATE` carries its thread ID in `data.id`, the parent forum ID in `data.parent_id`, and the title in `data.name`. The post body comes from its starter message, which can appear in `THREAD_CREATE` or arrive in a separate event.

```mermaid
flowchart TD
    gateway["Discord Gateway sends THREAD_CREATE"] --> starter{"Starter message available?"}
    starter -->|Yes| blocklist{"Allowed by the realtime blocklist?"}
    starter -->|No| wait["Wait for MESSAGE_CREATE for the same account and thread"]
    wait -->|Message matches| blocklist
    wait -->|One-second timeout| fallback["Schedule a read for the starter message"]
    fallback --> blocklist
    blocklist -->|No| ignored["Ignore the event"]
    blocklist -->|Yes| database["Save the thread and available starter message"]
    database --> socket["Broadcast THREAD_CREATE over the platform.gateway WebSocket"]
    socket --> active{"Do the active forum and account match?"}
    active -->|Yes| insert["Move the post to the top and call refreshForum"]
    active -->|No| load["Load the list from the database when the forum opens"]
```

For example, Scrapper receives post `thread-105` from `forum-42` for `account-A`.

1. **Gateway.** If `THREAD_CREATE` carries only title and metadata, the listener waits for a `MESSAGE_CREATE` from `account-A` with `channel_id = thread-105`. It uses the matching message as `first_message`. After a second without a match, it queues a fallback read for the starter message. If the fallback fails and no starter has arrived, it forwards the available thread metadata.
2. **Database.** The backend checks the realtime blocklist before writing. `ThreadChannel` uses ID `thread-105` and points to the parent forum with `channelId = forum-42`. If available, the starter message is saved in `DiscordMessage` with `channelId = thread-105`. If an earlier event already saved it, the backend can load it from the database while processing `THREAD_CREATE`.
3. **Dashboard.** Once the post is stored, the backend emits `platform.gateway`. If the operator has `forum-42` open for `account-A`, the dashboard moves the post to the top and calls `refreshForum` to fetch the latest data. When the operator opens the forum later, the list loads from the database.

In the excerpts, `// ...` marks omitted code.

## 1. Receive the post and its starter message from the Gateway

`startRealtimeSession` attaches a listener to the `realtime` tab and forwards dispatches from the Scrapper-managed account (`slaveId`) to the backend.

```js
const realtimeStatusHooks = createDiscordServerRealtimeStatusHooks(slaveId);
await discordBrowser.listenForGatewayEvents(
  ({ event, data, gatewayContext }) =>
    handleGatewayEvent({
      slaveId,
      event,
      data,
      onProcessingOutcome: realtimeStatusHooks
        ? (outcome) =>
            recordDiscordGatewayProcessingOutcome({
              gatewayContext,
              event,
              ...outcome,
            })
        : null,
    }),
  "realtime",
  realtimeStatusHooks
);
await discordBrowser.scrapeMessages(slaveId, { pageKey: "realtime" });
```

If `THREAD_CREATE` lacks `first_message`, the listener waits for `MESSAGE_CREATE` for the same account and thread. On a match, it forwards the enriched `THREAD_CREATE` before forwarding `MESSAGE_CREATE`. It waits 1,000 ms before starting the fallback.

```js
const enriched = addAttachmentLinks(d);

if (t === "THREAD_CREATE" && !enriched.first_message) {
  glog.info(`[Gateway] THREAD_CREATE missing content, buffering briefly: ${enriched.id}`);
  const pending = discordThreadEventCoordinator.bufferEnrichment({
    slaveId: this.userId,
    threadId: enriched.id,
    thread: enriched,
  });
  pending.entry.gatewayContext = gatewayContext;

  setTimeout(() => {
    if (discordThreadEventCoordinator.isCurrentEnrichment(pending.key, pending.entry)) {
      glog.info(
        `[Gateway] Enrichment timeout for thread ${enriched.id}. Enqueuing network intercept (queue size: ${threadEnrichQueue.length})...`
      );
      threadEnrichQueue.push({
        enriched,
        guildId: enriched.guild_id,
        threadId: enriched.id,
        browser: this.browser,
        invokeCallback,
        gatewayContext,
        pendingKey: pending.key,
        pendingEntry: pending.entry,
      });
      processThreadEnrichQueue();
    }
  }, THREAD_ENRICHMENT_TIMEOUT);

  return; // Stop here, wait for MESSAGE_CREATE
}

if (t === "MESSAGE_CREATE") {
  const pending = discordThreadEventCoordinator.consumeEnrichment({
    slaveId: this.userId,
    threadId: enriched.channel_id,
  });
  if (pending) {
    glog.info(
      `[Gateway] Matching MESSAGE_CREATE found for pending thread ${enriched.channel_id}. Enriching...`
    );
    const threadData = {
      ...pending.thread,
      first_message: enriched,
    };
    // Release the enriched THREAD_CREATE event first
    invokeCallback({
      event: "THREAD_CREATE",
      data: threadData,
      gatewayContext: pending.gatewayContext,
    });
  }
}

invokeCallback({ event: t, data: enriched, gatewayContext });
```

The fallback processes one thread at a time. When the message-list response arrives, it treats the oldest returned message as the starter. `completeEnrichment` forwards the event only if `MESSAGE_CREATE` has yet to enrich it.

```js
const processThreadEnrichQueue = async () => {
  if (threadEnrichRunning || threadEnrichQueue.length === 0) return;
  threadEnrichRunning = true;

  while (threadEnrichQueue.length > 0) {
    const task = threadEnrichQueue.shift();
    let tempPage = null;
    let finalData = task.enriched;
    try {
      const { guildId, threadId, browser } = task;
      if (!guildId || !threadId || !browser || browser.isClosed?.()) {
        logger.warn(`[Gateway] Thread enrich skipped for ${threadId}: browser unavailable`);
      } else {
        const threadUrl = `https://discord.com/channels/${guildId}/${threadId}`;
        const apiPattern = new RegExp(`/api/v\\d+/channels/${threadId}/messages`, "i");
        tempPage = await browser.newPage();

        const responsePromise = tempPage.waitForResponse(
          (resp) => apiPattern.test(resp.url()) && resp.status() === 200,
          { timeout: 20000 }
        );
        responsePromise.catch(() => {}); // suppress unhandled rejection

        await tempPage.goto(threadUrl, {
          waitUntil: "domcontentloaded",
          timeout: 15000,
        });

        const response = await responsePromise;
        const rawMessages = (await response.json().catch(() => [])) || [];

        if (Array.isArray(rawMessages) && rawMessages.length > 0) {
          const starterMessage = rawMessages[rawMessages.length - 1];
          finalData = { ...task.enriched, first_message: starterMessage };
        } else {
          logger.warn(`[Gateway] Thread enrich: no messages returned for thread ${threadId}`);
        }
      }
    } catch (err) {
      logger.warn(`[Gateway] Thread enrich failed for ${task.threadId}: ${err.message}`);
    } finally {
      if (tempPage && !tempPage.isClosed()) {
        await tempPage.close().catch(() => {});
      }
    }

    if (discordThreadEventCoordinator.completeEnrichment(task.pendingKey, task.pendingEntry)) {
      task.invokeCallback({
        event: "THREAD_CREATE",
        data: finalData,
        gatewayContext: task.gatewayContext,
      });
    }

    if (threadEnrichQueue.length > 0) {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  threadEnrichRunning = false;
};
```

## 2. Save the post and its starter message

`handleGatewayEvent` checks the realtime blocklist before writing.

```js
const blockMatch = await getDiscordBlockMatchForGatewayEvent(slaveId, event, data);
if (blockMatch.blocked) {
  reportOutcome("ignored_by_policy");
  return;
}
```

`upsertThreadChannelGateway` stores the title, starter content, and attachments in `ThreadChannel`, keyed on `(id, slaveId)`. If the payload has no starter content, it looks for a `DiscordMessage` with the same ID as the thread.

```js
const upsertThreadChannelGateway = async (slaveId, data = {}, starterMessage = getThreadStarterMessage(data)) => {
  const threadId = data.id;
  if (!threadId) return null;
  const parentChannelId = data.parent_id || data.channel_id || null;
  let serverId = null;
  if (parentChannelId) {
    const ch = await prisma.channel.findUnique({
      where: { id_slaveId: { id: parentChannelId, slaveId } },
      select: { serverId: true },
    });
    serverId = ch?.serverId || null;
  }
  if (!serverId && data.guild_id) {
    await ensureServer(slaveId, { id: data.guild_id, name: data.guild_name });
    serverId = data.guild_id;
  }
  const meta = data.thread_metadata || {};
  const existingStarterMessage = await prisma.discordMessage
    .findUnique({
      where: { id_slaveId: { id: threadId, slaveId } },
      select: {
        contentText: true,
        attachments: true,
        timestamp: true,
        authorId: true,
      },
    })
    .catch(() => null);
  const starterAttachments = Array.isArray(starterMessage?.attachments)
    ? asyncAttachmentsEnabled(slaveId)
      ? starterMessage.attachments
      : await buildAttachmentsWithPath(starterMessage.attachments, {
          slaveId,
          serverId: serverId || data.guild_id || null,
          channelId: threadId,
          messageId: starterMessage.id || threadId,
        })
    : null;
  const threadContent =
    typeof starterMessage?.content === "string" ? starterMessage.content : existingStarterMessage?.contentText || null;
  const threadAttachments = starterAttachments?.length
    ? starterAttachments
    : existingStarterMessage?.attachments || null;
  const threadCreatedAt =
    starterMessage?.timestamp || meta.create_timestamp || existingStarterMessage?.timestamp || null;
  const result = await upsertThreadChannel({
    where: { id_slaveId: { id: threadId, slaveId } },
    create: {
      id: threadId,
      slaveId,
      channelId: parentChannelId || "",
      serverId: serverId || null,
      name: data.name || null,
      // ... metadata thread lainnya
      content: threadContent,
      attachments: threadAttachments,
    },
    update: {
      channelId: parentChannelId || "",
      serverId: serverId || null,
      name: data.name || null,
      // ... metadata thread lainnya
      content: threadContent ?? undefined,
      attachments: threadAttachments || undefined,
    },
  });
  return {
    id: result.id,
    channelId: result.channelId,
    serverId: result.serverId,
    name: result.name,
    // ... metadata thread lainnya
    content: result.content,
    attachments: result.attachments,
  };
};
```

The `THREAD_CREATE` handler also stores the starter in `DiscordMessage` when included in the payload. A starter with text is sent to Opportunity in the background.

```js
const getThreadStarterMessage = (data = {}) => {
  const candidate =
    data.first_message ||
    data.starter_message ||
    data.message ||
    (Array.isArray(data.messages) ? data.messages.find((m) => m?.id === data.id) : null);

  if (!candidate || typeof candidate !== "object") return null;

  return deepSanitizeDbStrings({
    ...candidate,
    id: candidate.id || data.id,
    channel_id: candidate.channel_id || data.id,
    guild_id: candidate.guild_id || data.guild_id || null,
    timestamp:
      candidate.timestamp || data.thread_metadata?.create_timestamp || data.thread_metadata?.archive_timestamp || null,
  });
};
```

```js
case "THREAD_CREATE":
case "THREAD_UPDATE": {
  const starterMessage = getThreadStarterMessage(data);
  const threadData = await upsertThreadChannelGateway(slaveId, data, starterMessage);
  let syncedStarterMessage = null;
  if (starterMessage?.id && starterMessage?.channel_id) {
    syncedStarterMessage = await upsertMessage(slaveId, starterMessage, event);
  }
  broadcastPayload = threadData || data;
  if (syncedStarterMessage?.pipelineManaged) {
    publishedStarterId = syncedStarterMessage.id;
    broadcastPayload = { ...broadcastPayload, attachments: syncedStarterMessage.attachments };
  }
  if (event === "THREAD_CREATE" && syncedStarterMessage?.content) {
    opportunityService
      .processMessage(slaveId, syncedStarterMessage.threadId || starterMessage.channel_id || data.id, {
        id: syncedStarterMessage.id,
        contentText: syncedStarterMessage.content,
        authorId: syncedStarterMessage.authorId || starterMessage.author?.id || null,
        authorDisplay:
          syncedStarterMessage.authorDisplay ||
          starterMessage.author?.global_name ||
          starterMessage.author?.globalName ||
          starterMessage.author?.username ||
          null,
        authorUsername: syncedStarterMessage.authorUsername || starterMessage.author?.username || null,
        timestamp: syncedStarterMessage.timestamp || starterMessage.timestamp || null,
        timestampMs: syncedStarterMessage.timestampMs ?? null,
      })
      .catch((err) => {
        logger.warn(
          `[RealtimeSync] Background opportunity processing failed for forum starter ${syncedStarterMessage.id}`,
          err.message
        );
      });
  }
  processingResult = "processed";
  break;
}
```

Once the data is stored, the backend broadcasts `platform.gateway`. For `THREAD_CREATE`, `data.id` is the thread ID and `data.channelId` is the parent forum ID.

```js
broadcast(
  "platform.gateway",
  { slaveId, event: broadcastEvent, data: broadcastPayload },
  {
    message: "Database sync completed",
    // ... transform the payload using the event type and user role
  }
);
if (publishedStarterId) await markManagedMessagePublished(slaveId, publishedStarterId);
```

## 3. Show the post in the dashboard

The WebSocket handler adds the post when `slaveId` and the forum ID match the active forum. It moves the post to the top and then requests fresh data.

```ts
case "THREAD_CREATE": {
	const threadId =
		dataEvent.id ||
		dataEvent.thread_id ||
		dataEvent.threadId;
	const parentChannelId =
		dataEvent.parent_id ||
		dataEvent.parentChannelId ||
		dataEvent.channelId ||
		dataEvent.channel_id ||
		dataEvent.parent?.id ||
		dataEvent.channel?.id;
	const activeForumChannelId =
		selectedForumChannel?.id ||
		(selectedChannel?.type === "forum"
			? selectedChannel.id
			: undefined);
	const activeForumSlaveId =
		selectedForumChannel?.slaveId ||
		(selectedChannel?.type === "forum"
			? selectedChannel.slaveId
			: undefined);
	if (
		activeForumChannelId === parentChannelId &&
		activeForumSlaveId === slaveId
	) {
		addOrUpdateForumPost({
			id: String(threadId),
			slaveId: String(slaveId),
			serverId: String(serverId),
			channelId: String(parentChannelId),
			name:
				(dataEvent.name as string) ||
				"Untitled",
			// ... metadata post lainnya
			isSync: true,
		});
		bumpForumPost(String(threadId));
		refreshForum(
			activeForumSlaveId,
			activeForumChannelId,
		);
	}
	break;
}
```

`refreshForum` caps refreshes at once per second. The store fetches the latest list with `GET /api/v1/discord/forum/threadchannels`, using `slaveId` and `channelId`.

```ts
const forumRefreshTs = useRef(0);
const refreshForum = useCallback((slaveId?: string, channelId?: string) => {
	if (!slaveId || !channelId) return;
	const activeForum = useForumStore.getState().selectedForumChannel;
	const activeChannel = useServerStore.getState().selectedChannel;
	const isActiveForum =
		(activeForum &&
			activeForum.id === channelId &&
			activeForum.slaveId === slaveId) ||
		(activeChannel &&
			activeChannel.type === "forum" &&
			activeChannel.id === channelId &&
			activeChannel.slaveId === slaveId);
	if (!isActiveForum) return;
	const now = Date.now();
	if (now - forumRefreshTs.current < 1000) return;
	forumRefreshTs.current = now;
	useForumStore
		.getState()
		.fetchPosts(String(slaveId), String(channelId))
		.catch(() => void 0);
}, []);
```

```js
router.get("/discord/forum/threadchannels", discordController.listForumThreads);
```

The endpoint reads the `ThreadChannel` list and fetches the oldest stored message for each thread. Forum cards use `post.content` or the contents of `firstMessage` for the preview.

```js
const where = {
  channelId: channelId,
  slaveId,
};

const take = limit + 1;
const threads = await prisma.threadChannel.findMany({
  where,
  orderBy: [{ threadCreatedAt: "desc" }, { id: "desc" }],
  take,
  ...(cursor ? { skip: 1, cursor: { id_slaveId: { id: cursor, slaveId } } } : {}),
});

const hasMore = threads.length > limit;
const sliced = hasMore ? threads.slice(0, limit) : threads;
const nextCursor = hasMore && sliced.length ? sliced[sliced.length - 1].id : null;

// Fetch first message and message count for each thread
const threadIds = sliced.map((t) => t.id);

const [firstMessages, lastMessages, messageCounts] = await Promise.all([
  prisma.discordMessage.findMany({
    where: {
      channelId: { in: threadIds },
      slaveId,
    },
    orderBy: { timestampMs: "asc" },
    distinct: ["channelId"],
  }),
  // ... query the latest message and message count
]);

const firstMessageMap = {};
for (const msg of firstMessages) {
  firstMessageMap[msg.channelId] = {
    id: msg.id,
    content: msg.contentText,
    originalContentText: msg.originalContentText,
    authorId: msg.authorId,
    authorUsername: msg.authorUsername,
    authorGlobalName: msg.authorGlobalName,
    attachments: msg.attachments,
    embeds: msg.embeds,
    timestamp: msg.timestamp,
  };
}

// ... map the latest message timestamp and message count
const threadsWithFirstMessage = sliced.map((thread) => ({
  ...thread,
  actualMessageCount: messageCountMap[thread.id] || 0,
  lastMessageAt: lastMessageAtMap[thread.id] || null,
  firstMessage: (() => {
    const fm = firstMessageMap[thread.id] || null;
    if (!fm) return null;
    if (!isAdmin) {
      delete fm.originalContentText;
    }
    return fm;
  })(),
  isSync: isChannelSyncing(thread.id, slaveId) || isChannelQueued(thread.id, slaveId),
}));
```

```ts
const previewContent = post.content || post.firstMessage?.content || null;
const attachments =
	post.attachments ?? post.firstMessage?.attachments ?? null;
```

## Follow-up events

| Event | Effect |
| --- | --- |
| `THREAD_MESSAGE_CREATE` | The dashboard adds the reply and updates post activity in the active forum. The preview continues to show the starter. |
| `THREAD_UPDATE` | The backend updates thread metadata. The dashboard applies changes to fields such as title, archive status, and lock status. |
| `THREAD_DELETE` | The backend deletes the thread and its messages. The dashboard removes the post. |
| `THREAD_LIST_SYNC` | The backend stores thread metadata from Discord so it can recognize later messages as thread messages. |

## Diagnose missing posts

| Symptom | Check |
| --- | --- |
| The backend has yet to receive the post | Look for `[Gateway] THREAD_CREATE received` for its `threadId`, and check the account's realtime session. |
| The title appears with empty starter content | Look for `THREAD_CREATE missing content`, `Matching MESSAGE_CREATE found`, or `Thread enrich`. Check `ThreadChannel.content` and the starter in `DiscordMessage` for the same `slaveId`. |
| The event arrived and the post is absent from storage | Check the realtime blocklist and the `[RealtimeSync] Failed handling event THREAD_CREATE` log. |
| The stored post is missing from the dashboard | Check the `platform.gateway` payload, the active account and forum, and the `GET /api/v1/discord/forum/threadchannels` response. |
