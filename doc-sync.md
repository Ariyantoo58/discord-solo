# Kode sinkronisasi dan pengambilan data Discord

Dokumen ini memuat kode JavaScript dari backend Scrapper. Endpoint backend Scrapper memakai prefiks `/api/v1`. `slaveId` adalah ID akun Discord yang dikelola aplikasi, sedangkan `serverId` dan `channelId` berasal dari Discord. Komentar `// ...` di dalam cuplikan menandai bagian fungsi yang dilewati. Fungsi menggunakan dependensi dari modul backend tempatnya didefinisikan.

## Dampak memanggil API Discord secara langsung

Pemanggilan langsung terjadi ketika kode Scrapper membuat request HTTP sendiri ke Discord, baik dari backend maupun dari tab browser. Pada `messagesV2`, Discord Web mengirim request riwayat ketika halaman dibuka. Scrapper mengubah parameter `limit` pada request itu dan membaca responsnya. Pada fallback metadata thread di `discord-browser.js`, kode Scrapper membuat request tambahan dari tab browser. Keduanya tetap menghasilkan trafik ke Discord.

### Dampak pada sinkronisasi

| Respons atau kondisi | Dampak dan penanganan |
| --- | --- |
| `401 Unauthorized` | Kredensial dapat kedaluwarsa atau tidak valid. Hentikan percobaan untuk kredensial itu sampai autentikasi pulih. [Discord Rate Limits](https://docs.discord.com/developers/topics/rate-limits#invalid-request-limit-aka-cloudflare-bans) |
| `403 Forbidden` | Akses ke target ditolak. Periksa izin pada server atau channel sebelum mencoba ulang. Pada endpoint riwayat resmi, izin `READ_MESSAGE_HISTORY` yang tidak tersedia juga bisa menghasilkan daftar pesan kosong. [Discord Rate Limits](https://docs.discord.com/developers/topics/rate-limits#invalid-request-limit-aka-cloudflare-bans) · [Get Channel Messages](https://docs.discord.com/developers/resources/message#get-channel-messages) |
| `429 Too Many Requests` | Pengambilan tertunda atau gagal. Untuk integrasi API resmi, jadwalkan percobaan ulang berdasarkan header `Retry-After` atau nilai `retry_after` pada respons dan perhatikan apakah batas berlaku untuk rute, resource, atau secara global. [Discord Rate Limits](https://docs.discord.com/developers/topics/rate-limits#exceeding-a-rate-limit) |
| Akumulasi request tidak valid | Discord dapat membatasi sementara akses API dari IP sumber. Dampaknya dapat mengenai beberapa worker atau akun yang berbagi IP. Respons `401`, `403`, dan `429` umumnya dihitung, dengan pengecualian `429` ber-scope `shared`. [Discord Rate Limits](https://docs.discord.com/developers/topics/rate-limits#invalid-request-limit-aka-cloudflare-bans) |

Di jalur riwayat `messagesV2` dan multichannel, `assertDiscordMessagesResponse` memperlakukan HTTP `429` sebagai kegagalan fetch dan meneruskan statusnya. Fungsi itu sendiri tidak menjadwalkan retry. Status `409 slave_busy_sync_in_progress` berasal dari lock Scrapper. Parameter `limit` mengatur jumlah pesan yang diminta per respons, sedangkan rate limit mengatur jumlah request.

### Kebijakan akun dan batas API resmi

Discord melarang otomatisasi akun pengguna biasa di luar OAuth2/Bot API (*self-bot*) dan menyebut penutupan akun sebagai kemungkinan sanksi. Ketentuan Discord juga melarang scraping tanpa persetujuan tertulis. Kebijakan ini berlaku pada otomatisasi akun pengguna melalui browser maupun melalui request HTTP langsung. HTTP `429` menunjukkan rate limit. Konfirmasi suspend atau penutupan akun berasal dari status akun atau notifikasi Discord. [Automated User Accounts](https://support.discord.com/hc/en-us/articles/115002192352-Automated-User-Accounts-Self-Bots) · [Discord Terms of Service](https://discord.com/terms)

Untuk integrasi resmi, bot atau aplikasi OAuth2 hanya dapat mengakses resource sesuai izin dan cakupan yang diberikan. Bot yang dipasang di server tidak otomatis mendapatkan akses ke DM pribadi pengguna. Endpoint resmi `Get Channel Messages` mendokumentasikan batas `1–100` pesan per request, sementara jalur browser di dokumen ini mengizinkan nilai `limit` hingga `200` sebelum request dikirim. [Discord API Reference](https://docs.discord.com/developers/reference#authentication) · [Get Channel Messages](https://docs.discord.com/developers/resources/message#get-channel-messages)

## Ambil riwayat pesan satu percakapan

`POST /fetcher/messagesV2` menerima `slaveId`, `url`, dan `limit`. Handler menunggu pengambilan selesai dan mengembalikan hasilnya.

```js
async fetchViaBrowserV2(req, res, next) {
  try {
    const { url, limit, slaveId } = validate(discordFetchValidation, req.body);
    const result = await fetchDiscordMessagesViaNetwork({
      url,
      limit,
      slaveId,
    });

    return success(
      res,
      result,
      "Discord messages fetched via network response (v2, listens to API response after page load)"
    );
  } catch (err) {
    return next(err);
  }
},
```

`fetchDiscordMessagesViaNetwork` membuka Discord Web dengan sesi browser yang sudah tersimpan. Ia menunggu respons daftar pesan untuk channel yang dituju, menormalkan hasilnya, menyimpan pesan, dan melepas status sync di `finally`.

```js
import { chromium } from "patchright";
// ...
const launchDiscordNetworkContext = (sessionDir) =>
  chromium.launchPersistentContext(sessionDir, {
    headless: isHeadless(),
    channel: appConfig.playwright.browserChannel,
    chromiumSandbox: true,
    args: ["--start-minimized"],
  });

export const fetchDiscordMessagesViaNetwork = async ({ url, limit = 50, slaveId, skipLock = false }) => {
  let context;
  let page;
  let dmAvailability;
  let syncingMarked = false;
  const meta = parseDiscordUrl(url);
  const limitValue = Number.isFinite(Number(limit)) ? Math.min(Math.max(Number(limit), 1), 200) : 50;
  const { sessionDir } = await resolveSlaveSession(slaveId);
  const apiPattern = meta?.channelId
    ? new RegExp(`/api/v\\d+/channels/${meta.channelId}/messages`, "i")
    : /\/api\/v\d+\/channels\/\d+\/messages/i;

  try {
    if (!skipLock) {
      const started = await prisma.slaveAccount.updateMany({
        where: { id: slaveId, isSync: false },
        data: { isSync: true },
      });
      if (!started.count) {
        throw new ResponseError(409, "slave_busy_sync_in_progress");
      }
      syncingMarked = true;
    }

    if (meta?.channelId) {
      markChannelSyncing(meta.channelId, true, slaveId);
      publishMultichannelProgress([{ id: meta.channelId, slaveId, isSync: true }], {
        completed: 0,
        total: 1,
        percent: 0,
      });
    }

    context = await launchDiscordNetworkContext(sessionDir);
    page = await waitUntilLoggedInWithRetry(context, {
      slaveId,
      source: "fetch_messages_v2",
      logSource: "DiscordFetcherV2",
      profileRole: "master",
    });

    if (meta?.channelId && !meta.serverId) dmAvailability = observeDiscordDmAvailability(page, meta.channelId);

    await context.route(apiPattern, (route) => {
      const reqUrl = new URL(route.request().url());
      reqUrl.searchParams.set("limit", `${limitValue}`);
      route.continue({ url: reqUrl.toString() });
    });

    const responsePromise = page.waitForResponse(
      (resp) => {
        const targetUrl = resp.url();
        if (!apiPattern.test(targetUrl)) return false;
        if (meta?.channelId) {
          return targetUrl.includes(`/channels/${meta.channelId}/messages`);
        }
        return true;
      },
      { timeout: 60000 }
    );

    // Suppress unhandled rejection if navigation fails
    responsePromise.catch(() => {});

    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
    if ((await page.url()).includes("/login")) {
      throw new Error("discord_login_required");
    }
    await ensureDiscordAppReady(page);
    await verifyDiscordChannelUrl(url, page);

    const response = await responsePromise;
    const status = response?.status() ?? null;
    const apiUrl = response?.url() ?? null;
    const rawMessages = (await response.json().catch(() => [])) || [];
    await assertDiscordMessagesResponse(response, rawMessages, { slaveId, channelId: meta?.channelId });

    const normalized =
      Array.isArray(rawMessages) && rawMessages.length
        ? rawMessages.map((msg) => normalizeMessageFromApi(msg, meta)).filter(Boolean)
        : [];

    const withDownloadedAttachments = await enrichMessagesWithAttachmentPaths(normalized, {
      slaveId,
      channelId: meta?.channelId || null,
    });

    // Download and cache avatars
    const withCachedAvatars = await enrichMessagesWithCachedAvatars(withDownloadedAttachments, slaveId);

    if (withCachedAvatars.length) {
      await persistDiscordMessages(withCachedAvatars, {
        slaveId,
        logSource: "DiscordFetcherV2",
        skipAiFilter: true,
      });
      // Update channel/dm members with unique authorIds from fetched messages
      await updateChannelOrDmMembers(withCachedAvatars, {
        slaveId,
        channelId: meta?.channelId || null,
        serverId: meta?.serverId || null,
        logSource: "DiscordFetcherV2",
      });
    }

    return {
      messages: withCachedAvatars,
      count: withCachedAvatars.length,
      status,
      apiUrl,
      limit: limitValue,
      channelId: meta?.channelId || null,
      serverId: meta?.serverId || null,
    };
  } catch (err) {
    await archiveDiscordChannelOnError(err, {
      slaveId,
      channelId: meta?.channelId,
      closedDm: dmAvailability?.isClosed(),
    });
    logger.error("[DiscordFetcherV2] Failed fetching Discord messages via network", err);
    if (isLoginRequiredError(err)) {
      await handleLoginRequired({
        slaveId,
        source: "fetch_messages_v2",
        reason: err.message,
        logSource: "DiscordFetcherV2",
        profileRole: "master",
      });
    }
    throw err;
  } finally {
    dmAvailability?.dispose();
    if (syncingMarked) {
      await prisma.slaveAccount
        .update({
          where: { id: slaveId },
          data: { isSync: false },
        })
        .catch((e) => logger.warn(`[DiscordFetcherV2] Failed to reset syncing flag for slave ${slaveId}`, e));
    }
    if (meta?.channelId) {
      markChannelSyncing(meta.channelId, false, slaveId);
      publishMultichannelProgress([{ id: meta.channelId, slaveId, isSync: false }], {
        completed: 1,
        total: 1,
        percent: 100,
      });
    }
    if (page) {
      try {
        await page.close();
      } catch {
        /* ignore */
      }
    }
    if (context) {
      try {
        await context.close();
      } catch {
        /* ignore */
      }
    }
  }
};
```

`normalizeMessageFromApi` mengubah respons Discord menjadi data pesan yang dipakai aplikasi.

```js
const normalizeMessageFromApi = (msg, meta) => {
  if (!msg?.id) return null;
  const tsMs = msg.timestamp ? Date.parse(msg.timestamp) : null;
  const authorUsername =
    typeof msg.author?.username === "string" && msg.author.username.trim() ? msg.author.username.trim() : null;
  const authorGlobalName =
    typeof msg.author?.global_name === "string" && msg.author.global_name.trim()
      ? msg.author.global_name.trim()
      : typeof msg.author?.globalName === "string" && msg.author.globalName.trim()
        ? msg.author.globalName.trim()
        : null;

  const referencedMessageId = msg.referenced_message?.id || msg.message_reference?.message_id || null;
  const _isForward = (msg.flags & 16384) !== 0 || (msg.message_snapshots && msg.message_snapshots.length > 0);

  return {
    type: typeof msg.type === "number" ? msg.type : null,
    msgId: msg.id,
    channelId: msg.channel_id || meta?.channelId || null,
    serverId: meta?.serverId || msg.guild_id || null,
    authorId: msg.author?.id || null,
    display: buildAuthorDisplay(msg.author),
    authorUsername,
    authorGlobalName,
    avatar: buildAvatarUrl(msg.author),
    contentText: msg.content ?? null,
    contentHtml: null,
    mentions: Array.isArray(msg.mentions) ? msg.mentions : null,
    mentionRoles: Array.isArray(msg.mention_roles) ? msg.mention_roles : null,
    mentionEveryone: typeof msg.mention_everyone === "boolean" ? msg.mention_everyone : null,
    tts: typeof msg.tts === "boolean" ? msg.tts : null,
    pinned: typeof msg.pinned === "boolean" ? msg.pinned : null,
    flags: Number.isFinite(msg.flags) ? msg.flags : null,
    components: Array.isArray(msg.components) ? msg.components : null,
    embeds: Array.isArray(msg.embeds) ? msg.embeds : null,
    messageReference: msg.message_reference || null,
    referencedMessage: msg.referenced_message || null,
    replyTo: referencedMessageId,
    replyAuthor: buildAuthorDisplay(msg.referenced_message?.author) || msg.referenced_message?.author?.username || null,
    replyContent: msg.referenced_message?.content || null,
    replyAuthorAvatar: msg.referenced_message?.author ? buildAvatarUrl(msg.referenced_message.author) : null,
    replyMention: msg.referenced_message?.author?.id ? `<@${msg.referenced_message.author.id}>` : null,
    reactions: Array.isArray(msg.reactions) ? msg.reactions : null,
    attachments: normalizeAttachments(msg.attachments),
    images: null,
    videos: null,
    files: null,
    timestamp: msg.timestamp ?? null,
    timestampMs: Number.isFinite(tsMs) ? tsMs : null,
    messageSnapshots: msg.message_snapshots || null,
    // Discord DM call system message (type 3): { ended_timestamp, participants }.
    call: msg.call ?? null,
  };
};
```

Di `persistDiscordMessages`, kunci upsert adalah pasangan ID pesan dan `slaveId`. Jika pipeline attachment asinkron berlaku, penyimpanan diteruskan ke `persistManagedDiscordMessage`.

```js
const persist =
  asyncAttachmentsEnabled(slaveId) || managedPolicies.has(id)
    ? async (args) => {
        const policy =
          managedPolicies.get(id) || (await captureAttachmentPolicy(slaveId, data.channelId, data.authorId));
        return persistManagedDiscordMessage({
          create: args.create,
          update: args.update,
          policy: { ...policy, serverId: data.serverId },
          kind: "history",
        });
      }
    : (args) => prisma.discordMessage.upsert(args);
return persist({
  where: { id_slaveId: { id, slaveId: data.slaveId } },
  create: {
    id,
    attachments: attachmentsWithAiFilter,
    embeds,
    images,
    videos,
    files,
    contentText,
    contentHtml,
    originalContentText: nextOriginalContentText,
    messageSnapshots,
    messageReference,
    referencedMessage,
    // New scraped message with attachments → mark message-level invoice
    // status "unchecked" so the on-enable/cron scan detects it; otherwise
    // default "approved". On update, aiInvoices is left untouched (preserved).
    aiInvoices: attachmentsWithAiFilter && attachmentsWithAiFilter.length > 0 ? "unchecked" : "approved",
    ...data,
  },
  update: {
    ...data,
    // Plain re-scrape: preserve existing content, don't clobber.
    // Filtered message: store the MASKED value in contentText and keep the
    // REAL value in originalContentText — but only when it differs (so
    // non-filtered messages never store an original equal to the content).
    contentText: nextContentText,
    contentHtml: existing?.contentHtml || contentHtml,
    originalContentText: nextOriginalContentText,
    messageSnapshots: messageSnapshots === null ? existing?.messageSnapshots : messageSnapshots,
    messageReference: messageReference === null ? existing?.messageReference : messageReference,
    referencedMessage: referencedMessage === null ? existing?.referencedMessage : referencedMessage,
    // Only update attachment fields if new data exists (prevent overwriting existing data on re-scrape)
    ...(attachmentsWithAiFilter && attachmentsWithAiFilter.length > 0
      ? { attachments: attachmentsWithAiFilter }
      : {}),
    ...(embeds && embeds.length > 0 ? { embeds } : {}),
    ...(images && images.length > 0 ? { images } : {}),
    ...(videos && videos.length > 0 ? { videos } : {}),
    ...(files && files.length > 0 ? { files } : {}),
  },
});
```

## Sync struktur dari Discord Gateway

`POST /fetcher/gateway-structure` mengunci akun lalu menjalankan `fetchStructureViaGateway` di latar belakang.

```js
export async function fetchStructureViaGatewayInBackground(slaveId) {
  const jobId = randomUUID();
  const adminIds = await getAdminIds();

  // Mark as syncing early to prevent double sync
  const started = await prisma.slaveAccount.updateMany({
    where: { id: slaveId, isSync: false },
    data: { isSync: true },
  });

  if (!started.count) {
    throw new ResponseError(409, "slave_busy_sync_in_progress");
  }

  publishGatewayStructureProgress({
    jobId,
    slaveId,
    phase: "accepted",
    status: "running",
    message: "Gateway structure fetch accepted (running in background)",
    data: { progress: { percent: 0 } },
    userIds: adminIds,
  });

  // Run in background
  (async () => {
    try {
      await fetchStructureViaGateway(slaveId, true);
    } catch (err) {
      logger.error(`[GatewayFetcher] Background fetch failed for slave ${slaveId}`, err);
    }
  })();

  return { started: true, slaveId, jobId };
}
```

Worker memakai event `READY` untuk memperoleh profil, server, channel, dan DM yang tersedia di sesi. Progres dipublikasikan melalui `fetcher.structure.progress`. Worker membuat `jobId` sendiri, sehingga fase `accepted` memakai ID yang berbeda dari fase worker.

```js
export async function fetchStructureViaGateway(slaveId, skipLock = false) {
  const jobId = randomUUID();
  const adminIds = await getAdminIds();
  const { sessionDir } = await resolveSlaveSession(slaveId);
// ...
  const browser = DiscordBrowser.getOrCreate({
    userDataDir: sessionDir,
    headless: isHeadless(),
  });

  try {
    await browser.ensureReady();
// ...
    const readyData = await browser.captureGatewayPayload("READY");

    if (!readyData) {
      throw new Error("failed_to_capture_ready_event");
    }
// ...
    const slaveIdStr = slaveId.toString();

    // Extract and normalize data
    const profile = readyData.user;

    // 1. Save Profile to SlaveAccount
    if (profile) {
      await prisma.slaveAccount.update({
        where: { id: slaveIdStr },
        data: {
          isReady: true,
          lastCheck: new Date(),
          platformId: profile.id,
          platformUsername: profile.username,
        },
      });
// ...
    }

    // 2. Collect ALL avatar URLs first for batch download
    const guildsRaw = readyData.guilds || [];
    const dmsRaw = readyData.private_channels || [];
    const usersRaw = readyData.users || [];
// ...
  } catch (err) {
    logger.error(`[GatewayFetcher] Failed for slave ${slaveId}`, err);
    publishGatewayStructureProgress({
      jobId,
      slaveId,
      phase: "error",
      status: "error",
      message: err?.message || "Gateway structure fetch failed",
      data: { progress: { percent: 100 }, error: err?.message },
      userIds: adminIds,
    });
    throw err;
  } finally {
    // Reset syncing flag
    await prisma.slaveAccount
      .update({
        where: { id: slaveId },
        data: { isSync: false },
      })
      .catch(() => {});

    await browser.close();
  }
}
```

`DiscordBrowser.captureGatewayPayload` mendekompresi frame WebSocket dan mengambil `parsed.d` dari event yang diminta. Untuk sync struktur, event tersebut adalah `READY`.

```js
async captureGatewayPayload(eventName = "READY", pageKey = "gateway-capture", { timeoutMs = 60000 } = {}) {
  const page = await this.getPage(pageKey);
  logger.info(`Capturing Discord Gateway ${eventName} event on page ${pageKey}`);

  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 60000;

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`gateway_${eventName.toLowerCase()}_timeout`));
    }, effectiveTimeoutMs);

    const cleanup = () => {
      clearTimeout(timeout);
      // We don't remove websocket listener here because Playwright doesn't easily allow removing individual callbacks
      // But since we are likely using a dedicated pageKey, it should be fine.
    };

    page.on("websocket", (ws) => {
      const url = ws.url();
      if (!isDiscordGatewayWsUrl(url)) return;

      const inflator = zlib.createInflate({
        chunkSize: 128 * 1024,
        flush: zlib.Z_SYNC_FLUSH,
      });

      let chunks = [];
      let chunksLength = 0;

      inflator.on("data", (chunk) => {
        chunks.push(chunk);
        chunksLength += chunk.length;
      });

      inflator.on("error", (err) => {
        logger.error(`[GatewayCapture] Inflator error`, { error: err });
        chunks = [];
        chunksLength = 0;
      });

      ws.on("framereceived", (frame) => {
        try {
          const opcode = frame?.opcode ?? frame?.opCode ?? null;
          if (opcode === 8) return; // Skip close frame

          const payload = Buffer.isBuffer(frame.payload)
            ? frame.payload
            : typeof frame.payload === "string"
              ? Buffer.from(frame.payload)
              : null;

          if (!payload || payload.length === 0) return;

          // Only binary frames are compressed in Discord Gateway
          const isBinaryFrame = opcode === 2 || Buffer.isBuffer(frame.payload);
          if (!isBinaryFrame) return;

          try {
            inflator.write(payload);
          } catch (writeErr) {
            logger.error(`[GatewayCapture] Inflate write failed`, { error: writeErr });
            return;
          }

          if (hasZlibSyncSuffix(payload)) {
            inflator.flush(zlib.Z_SYNC_FLUSH, () => {
              try {
                if (chunksLength === 0) return;

                const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, chunksLength);
                chunks = [];
                chunksLength = 0;

                const text = buffer.toString("utf8");
                const parsed = JSON.parse(text);

                if (parsed.op === 0 && parsed.t === eventName) {
                  logger.info(`✅ Captured Gateway event: ${eventName}`);
                  cleanup();
                  resolve(parsed.d);
                }
              } catch (_e) {
                // ignore parse errors for non-matching messages
              }
            });
          }
        } catch (e) {
          logger.error(`[GatewayCapture] Frame processing error`, { error: e });
        }
      });

      ws.on("close", () => {
        // Re-attach dummy error listener to avoid noise/crash on shutdown
        inflator.removeAllListeners("error");
        inflator.on("error", () => {});
        try {
          inflator.end();
        } catch (_e) {
          // ignore
        }
      });
    });

    // Trigger the gateway connection by navigating to Discord
    page
      .goto("https://discord.com/channels/@me", {
        waitUntil: "domcontentloaded",
      })
      .catch((err) => {
        cleanup();
        reject(err);
      });
  });
}
```

Bagian penyimpanan upsert server, kategori, channel, dan DM menggunakan `id` dan `slaveId`.

```js
// 3. Save Guilds (Servers), Categories, and Channels
for (const g of guildsRaw) {
  const p = g.properties;
  if (!p?.id) continue;

  const serverIconUrl = p.icon ? `https://cdn.discordapp.com/icons/${p.id}/${p.icon}.png` : null;
  const finalServerIcon = getCachedAvatar(serverIconUrl);

  // Upsert Server
  const upsertedServer = await prisma.server.upsert({
    where: { id_slaveId: { id: p.id, slaveId: slaveIdStr } },
    create: {
      id: p.id,
      slaveId: slaveIdStr,
      name: p.name || `Server ${p.id}`,
      ownerId: p.owner_id || null,
      icon: finalServerIcon,
      memberCount: Number.isInteger(g.member_count) && g.member_count >= 0 ? g.member_count : null,
    },
    update: {
      name: p.name || undefined,
      ownerId: p.owner_id || undefined,
      icon: finalServerIcon || undefined,
      memberCount: Number.isInteger(g.member_count) && g.member_count >= 0 ? g.member_count : undefined,
    },
  });

// ...
  // Process nested channels in this guild
  const channelsInGuild = g.channels || [];

  // Pass 1: Save Categories (those without parent_id)
  for (const c of channelsInGuild) {
    if (!c.parent_id && !c.last_message_id) {
      await prisma.channelCategory.upsert({
        where: { id_slaveId: { id: c.id, slaveId: slaveIdStr } },
        create: {
          id: c.id,
          slaveId: slaveIdStr,
          serverId: p.id,
          name: c.name || "",
          sort: c.position || 0,
        },
        update: {
          name: c.name || undefined,
          sort: c.position || 0,
        },
      });
    }
  }

  // Pass 2: Save regular channels (those with parent_id)
  for (const c of channelsInGuild) {
    if (c.parent_id || c.last_message_id) {
      const type = mapChannelType(c.type);
      await prisma.channel.upsert({
        where: { id_slaveId: { id: c.id, slaveId: slaveIdStr } },
        create: {
          id: c.id,
          slaveId: slaveIdStr,
          serverId: p.id,
          name: c.name || "",
          type: type,
          categoryId: c.parent_id,
          sort: c.position || 0,
        },
        update: {
          archived: false,
          name: c.name || undefined,
          type: type,
          categoryId: c.parent_id || undefined,
          sort: c.position || 0,
        },
      });
    }
  }
}
// ...
// 4. Save DMs (from private_channels)
for (const { dm, participants, recipientIds, username, name, type, isGroup } of dmDescriptors) {
  // Get cached iconMembers (including default avatars)
  const iconMembers = [];
  for (const participant of participants) {
    if (participant.id) {
      const avatarUrl = participant.avatar
        ? `https://cdn.discordapp.com/avatars/${participant.id}/${participant.avatar}.png`
        : getDefaultAvatarUrl(participant.id);
      iconMembers.push(getCachedAvatar(avatarUrl));
    }
  }

  await prisma.dm.upsert({
    where: { id_slaveId: { id: dm.id, slaveId: slaveIdStr } },
    create: {
      id: dm.id,
      slaveId: slaveIdStr,
      name: name,
      username,
      type,
      href: `https://discord.com/channels/@me/${dm.id}`,
      position: 0,
      recipient_ids: recipientIds,
      members: recipientIds,
      iconMembers: iconMembers.length > 0 ? iconMembers : null,
    },
    update: {
      archived: false,
      name: name,
      username: isGroup ? null : username || undefined,
      type,
      recipient_ids: recipientIds,
      members: recipientIds,
      iconMembers: iconMembers.length > 0 ? iconMembers : undefined,
    },
  });
}
```

## Sync beberapa percakapan

`POST /fetcher/multichannel` mengirim target Discord ke `enqueueMultiChannelFetch`. Fungsi mengabaikan target yang sedang diproses atau sudah ada di antrean, mengelompokkan target per akun, lalu memulai worker.

```js
export const enqueueMultiChannelFetch = (configs) => {
  if (!Array.isArray(configs)) return 0;

  const toQueue = configs.filter((c) => {
    return !isChannelSyncing(c.channelId, c.slaveId) && !isChannelQueued(c.channelId, c.slaveId);
  });

  if (toQueue.length > 0) {
    const slaveGroups = toQueue.reduce((acc, curr) => {
      if (!acc[curr.slaveId]) acc[curr.slaveId] = [];
      acc[curr.slaveId].push(curr);
      return acc;
    }, {});
// ...
    for (const [slaveId, batch] of Object.entries(slaveGroups)) {
      batch.forEach((c) => {
        markChannelQueued(c.channelId, true, slaveId);
      });
      const existing = slaveQueues.get(slaveId) || [];
      slaveQueues.set(slaveId, [...existing, ...batch]);

      publishMultichannelProgress(
        batch.map((c) => ({
          id: c.channelId,
          slaveId: c.slaveId,
          isSync: true,
          // Include thread channel info if available from enriched config
          ...(c.isThreadChannel && {
            threadChannelId: c.threadChannelId,
            parentChannelId: c.parentChannelId,
            isThreadChannel: true,
          }),
        })),
        null,
        { actorUserId: batch[0]?.actorUserId }
      );

      runSlaveFetchWorker(slaveId).catch((err) => {
        logger.error(`[FetchQueue] Worker start failed for slave ${slaveId}`, err);
        logActivityError({
          userId: null,
          action: "DISCORD_FETCH_QUEUE_START_ERROR",
          endpoint: "internal",
          requestBody: { slaveId },
          error: err,
          userAgent: "DiscordBackgroundExecutor",
          platform: "discord",
          type: "message_fetch",
          slaveId,
        });
      });
    }
  }

  return toQueue.length;
};
```

Berikut bagian `runSlaveFetchWorker` yang membaca respons pesan dan mencari thread di dalamnya. Progres antrean diterbitkan melalui `fetcher.multichannel.progress`.

```js
const url = serverId
  ? `https://discord.com/channels/${serverId}/${channelId}`
  : `https://discord.com/channels/@me/${channelId}`;

const limitValue = Number.isFinite(Number(limit)) ? Math.min(Math.max(Number(limit), 1), 200) : 50;
const apiPattern = new RegExp(`/api/v\\d+/channels/${channelId}/messages`, "i");
// ...
const pageKey = `sync-${channelId}`;
let page;
let dmAvailability;
try {
  page = await browser.getPage(pageKey);
  if (!serverId && !isThreadChannel) dmAvailability = observeDiscordDmAvailability(page, channelId);
  await page.route(apiPattern, (route) => {
    const reqUrl = new URL(route.request().url());
    reqUrl.searchParams.set("limit", `${limitValue}`);
    route.continue({ url: reqUrl.toString() });
  });

  const responsePromise = page.waitForResponse(
    (resp) => {
      const targetUrl = resp.url();
      return apiPattern.test(targetUrl) && targetUrl.includes(`/channels/${channelId}/messages`);
    },
    { timeout: 60000 }
  );

  // Suppress unhandled rejection if navigation fails
  responsePromise.catch(() => {});

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  if ((await page.url()).includes("/login")) {
    // Session expired while working — abort the whole batch and let the
    // outer handler mark the slave logged-out + notify admins.
    throw new Error("discord_login_required");
  }
  await ensureDiscordAppReady(page);
  await browser.verifyChannelUrl(url, page);

  const response = await responsePromise;
  const rawMessages = (await response.json().catch(() => [])) || [];
  await assertDiscordMessagesResponse(response, rawMessages, { slaveId, channelId });

  // Detect threads from raw messages
  const detectedThreads = detectThreadsFromRawMessages(rawMessages, { serverId, channelId });
  scrapedData.channels[channelId].threads = detectedThreads;
// ...
  // Persist thread channels to database
  if (detectedThreads.length > 0) {
    await persistThreadChannels(detectedThreads, {
      slaveId,
      logSource: "SlaveWorker",
    });
  }

  const meta = { serverId, channelId };
  const normalized = Array.isArray(rawMessages)
    ? rawMessages.map((msg) => normalizeMessageFromApi(msg, meta)).filter(Boolean)
    : [];

  const withDownloadedAttachments = await enrichMessagesWithAttachmentPaths(normalized, {
    slaveId,
    channelId,
  });
// ...
  const withCachedAvatars = await enrichMessagesWithCachedAvatars(withDownloadedAttachments, slaveId);

  const filteredMessages = await applyAiFilterToMessages(withCachedAvatars, {
    slaveId,
    channelId,
    serverId,
    resourceType: "channel",
    aiFilter: config?.aiFilter === true,
  }).catch((err) => {
    logger.warn(`[AiFilter] Filter failed for channel ${channelId}, marking unchecked`, err);
    return withCachedAvatars.map((msg) => ({ ...msg, aiFilterStatus: "unchecked" }));
  });

  scrapedData.channels[channelId].messages = filteredMessages;

  if (withCachedAvatars.length) {
    await persistDiscordMessages(filteredMessages, {
      slaveId,
      logSource: "SlaveWorker",
      skipAiFilter: true,
    });
```

Untuk setiap thread yang terdeteksi saat `fetchThreads` aktif, worker membuka URL thread, membaca respons pesannya, dan menyimpan hasil normalisasi.

```js
if (fetchThreads && detectedThreads.length > 0) {
  logger.info(
    `[SlaveWorker] Fetching messages from ${detectedThreads.length} threads in channel ${channelId}`
  );

  for (const thread of detectedThreads) {
    try {
      const threadUrl = serverId
        ? `https://discord.com/channels/${serverId}/${thread.threadId}`
        : `https://discord.com/channels/@me/${thread.threadId}`;

      const threadApiPattern = new RegExp(`/api/v\\d+/channels/${thread.threadId}/messages`, "i");

      // Route for thread API (page-scoped, same throwaway tab)
      await page.route(threadApiPattern, (route) => {
        const reqUrl = new URL(route.request().url());
        reqUrl.searchParams.set("limit", `${limitValue}`);
        route.continue({ url: reqUrl.toString() });
      });

      const threadResponsePromise = page.waitForResponse((resp) => threadApiPattern.test(resp.url()), {
        timeout: 60000,
      });

      // Suppress unhandled rejection if navigation fails
      threadResponsePromise.catch(() => {});

      await page.goto(threadUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      await ensureDiscordAppReady(page);

      const threadResponse = await threadResponsePromise;
      const threadRawMessages = (await threadResponse.json().catch(() => [])) || [];

      const threadMeta = {
        threadId: thread.threadId,
        parentChannelId: channelId,
        serverId,
      };

      // Normalize thread messages to DiscordMessage format (untuk simpan ke table messages)
      logger.info(`[SlaveWorker-Thread] Raw thread messages count: ${threadRawMessages.length}`);

      const normalizedThreadMessages = Array.isArray(threadRawMessages)
        ? threadRawMessages
            .map((msg) => normalizeThreadMessageToDiscordMessage(msg, threadMeta))
            .filter(Boolean)
        : [];
// ...
      if (threadWithCachedAvatars.length) {
// ...
        await persistDiscordMessages(filteredThreadMessages, {
          slaveId,
          logSource: "SlaveWorker-Thread",
          skipAiFilter: true,
        });
// ...
      }
// ...
    } catch (threadErr) {
      logger.error(`[SlaveWorker] Failed fetching thread ${thread.threadId}`, threadErr);
      scrapedData.channels[channelId].threadMessages[thread.threadId] = {
        threadInfo: thread,
        messages: [],
        count: 0,
        error: threadErr.message,
      };
    }
  }
}
```

### Sync channel yang sering dibuka

`POST /platform/channels/sync-top` memilih target dari catatan kunjungan, menyaring akun berdasarkan `isReady`, lalu memakai antrean multichannel.

```js
export async function runAutoSyncTopChannels() {
  logger.info("[Scheduler] Running auto-sync for top viewed channels...");
  try {
    const topChannels = await getTopViewedChannels({
      userRole: "user",
      days: 30,
      limit: 5,
    });

    if (topChannels.length === 0) {
      logger.info("[Scheduler] No top channels found, skipping sync");
      return;
    }

    // Only sync channels whose slave is still logged in. `isReady` is flipped to false on
    // logout / login-required (see discord-common-service), so a logged-out slave here would just
    // fail with `*_login_required` and waste a browser launch — skip it.
    const slaveIds = [...new Set(topChannels.map((ch) => ch.slaveId).filter(Boolean))];
    const readySlaves = await prisma.slaveAccount.findMany({
      where: { id: { in: slaveIds }, isReady: true },
      select: { id: true },
    });
    const readySlaveIds = new Set(readySlaves.map((s) => s.id));

    const channels = topChannels
      .filter((ch) => readySlaveIds.has(ch.slaveId))
      .map((ch) => ({
        channelId: ch.channelId,
        slaveId: ch.slaveId,
        serverId: ch.serverId || undefined,
        limit: 50,
      }));

    const skipped = topChannels.length - channels.length;
    if (channels.length === 0) {
      logger.info(`[Scheduler] All ${topChannels.length} top-channel slaves are logged out — skipping auto-sync`);
      return;
    }
    if (skipped > 0) {
      logger.info(`[Scheduler] Skipping ${skipped} top channel(s) whose slave is logged out`);
    }

    logger.info(`[Scheduler] Syncing ${channels.length} top channels: ${channels.map((c) => c.channelId).join(", ")}`);

    const result = await fetchUnifiedMultichannel(channels);

    logger.info(
      `[Scheduler] Auto-sync enqueued — Discord: ${result.summary?.discordEnqueued || 0}, Slack: ${result.summary?.slackEnqueued || 0}`
    );
  } catch (err) {
    logger.error("[Scheduler] Auto-sync top channels failed:", err);
  }
}
```

## Full sync satu akun

`POST /fetcher/full` dan `/fetcher/fall` memulai `runFullFetchProcess` di latar belakang. Potongan ini memperlihatkan urutan profil, server, channel, DM, dan riwayat per target. Ringkasan `fetcher.full.progress` menghitung target yang berhasil dan gagal.

```js
try {
  const meResult = await fetchCurrentUserProfile({ slaveId, skipLock: true });
  summary.me = {
    success: true,
    status: meResult?.status ?? null,
    apiUrl: meResult?.apiUrl ?? null,
    userId: meResult?.userId ?? null,
    username: meResult?.profile?.user?.username ?? null,
    profile: meResult?.profile ?? null,
  };
  progress.completed += 1;
  emit("profile", "success", "Fetched current user profile", summary.me);
} catch (err) {
// ...
  if (isLoginRequiredError(err)) {
    throw err;
  }
}
// ...
const serverResult = await fetchServers({ slaveId }, true);
const servers = serverResult?.servers || [];
summary.serversFetched = servers.length;
units.serversTotal = servers.length;
progress.completed += 1;
emit("servers", "success", "Fetched servers", { count: summary.serversFetched });
// ...
const channelTargets = [];
for (const server of servers) {
  try {
    const channelResult = await fetchChannels(
      {
        slaveId,
        serverId: server.id,
      },
      true
    );
    const channels = channelResult?.channels || [];
    summary.channelsFetched += channels.length;
    units.channelsTotal += channels.length;
    channelTargets.push(...buildChannelTargets(channels, server.id));
    progress.completed += 1;
    units.serversDone += 1;
    emit("channels", "success", "Fetched channels for server", {
      serverId: server.id,
      count: channels.length,
    });
  } catch (err) {
// ...
    if (isLoginRequiredError(err)) {
      throw err;
    }
  }
}

let dmTargets = [];
try {
  const dms = await listDirectMessages({ slaveId });
  summary.dmsFetched = dms.length;
  dmTargets = buildDmTargets(dms);
  units.dmsTotal = dms.length;
  units.dmsDone = dms.length; // DMs fetched in one step
  progress.completed += 1;
  emit("dms", "success", "Fetched DMs", { count: summary.dmsFetched });
} catch (err) {
  logger.warn(`[FullFetch] Failed fetching DMs for slave ${slaveId}`, err);
  summary.dmError = err?.message || "fetch_dms_failed";
  units.dmsTotal = 1;
  units.dmsDone = 1;
  progress.completed += 1;
  emit("dms", "error", summary.dmError, { error: summary.dmError });
  if (isLoginRequiredError(err)) {
    throw err;
  }
}

const targets = [...channelTargets, ...dmTargets];
// ...
for (let i = 0; i < targets.length; i += 1) {
  const target = targets[i];
  try {
    const result = await fetchDiscordMessagesViaNetwork({
      url: target.url,
      slaveId,
      limit,
      skipLock: true,
    });
    const fetchedCount = Number.isFinite(result?.count)
      ? result.count
      : Array.isArray(result?.messages)
        ? result.messages.length
        : 0;

    summary.messageFetches.push({
      ...target,
      success: true,
      fetchedCount,
    });
    progress.completed += 1;
    units.messagesDone += 1;
    units.messagesSuccess += 1;
    emit("messages.fetch", "success", "Messages fetched", {
      target,
      fetchedCount,
      index: i + 1,
      total: targets.length,
    });
  } catch (err) {
    logger.warn(`[FullFetch] Failed fetching messages for ${target.url}`, err);
    summary.messageFetches.push({
      ...target,
      success: false,
      error: err?.message || "fetch_messages_failed",
    });
    progress.completed += 1;
    units.messagesDone += 1;
    units.messagesFailed += 1;
    emit("messages.fetch", "error", "Failed fetching messages", {
      target,
      error: err?.message || "fetch_messages_failed",
      index: i + 1,
      total: targets.length,
    });
    if (isLoginRequiredError(err)) {
      throw err;
    }
  }
}

summary.messageFetchSummary = {
  total: summary.messageFetches.length,
  success: summary.messageFetches.filter((item) => item.success).length,
  failed: summary.messageFetches.filter((item) => !item.success).length,
};
progress.completed += 1;
emit("messages.summary", "success", "Message fetch summary", summary.messageFetchSummary);

progress.completed = progress.totalSteps || progress.completed;
emit("done", "success", "Full fetch finished", summary, { forceDone: true });
return summary;
```

## Sync anggota channel dan peserta DM

`POST /platform/fetcher/member` menerima satu target. `POST /platform/fetcher/members` menerima array target. `DiscordBrowser.scrapeMembers` mengumpulkan peserta DM dari `READY` dan anggota guild dari `GUILD_MEMBER_LIST_UPDATE`.

```js
const text = buffer.toString("utf8");
const parsed = JSON.parse(text);

const t = parsed.t;
const d = parsed.d;

if (t === "READY") {
  const { private_channels, users, user } = d;
  if (private_channels?.length > 0) {
    private_channels.forEach((channel) => {
      if (channel.id === channelId) {
        const { recipient_ids } = channel;
        // get users from recipient_ids
        const recipients = recipient_ids.map((id) => users.find((user) => user.id === id));

        // add recipients to capturedMembers
        recipients.forEach((recipient) => {
          if (recipient) {
            capturedMembers.set(recipient.id, recipient);
          }
        });

        capturedMembers.set(user.id, user);
      }
    });
  }
}

if (parsed.op === 0 && parsed.t === "GUILD_MEMBER_LIST_UPDATE") {
  logger.info(`👥 [Scrape] Processing members...`);
  const d = parsed.d;
  const members = [];

  if (d.ops) {
    d.ops.forEach((op) => {
      if (op.items) {
        op.items.forEach((item) => {
          if (item.member) members.push(item.member);
        });
      }
      if (op?.item.member) {
        members.push(op.item.member);
      }
    });
  }

  if (d.members && Array.isArray(d.members)) {
    for (const member of d.members) {
      members.push(member);
    }
  }

  if (members.length > 0) {
    logger.info(`👤 [Scrape] Found ${members.length} members`);
    members.forEach((m) => {
      if (m.user?.id) {
        capturedMembers.set(m.user.id, m.user);
      }
    });
  }
}
```

`fetchDiscordMembers` menyimpan profil peserta dan keanggotaan channel dalam satu transaksi. Progres diterbitkan melalui `scraping.member.updated`.

```js
const fetchDiscordMembers = async ({ slaveId, channelId, serverId, sessionDir }) => {
  const instanceObj = await getOrInitBrowser(slaveId, "discord", sessionDir);
  const browser = instanceObj.browser;

  try {
    const targetUrl = serverId
      ? `https://discord.com/channels/${serverId}/${channelId}`
      : `https://discord.com/channels/@me/${channelId}`;

    logger.info(`[MemberFetcher] Scraping members from: ${targetUrl}`);

    const pageKey = `scrape-${slaveId}`;
    const members = await browser.scrapeMembers(targetUrl, { channelId, pageKey });

    logger.info(`[MemberFetcher] Found ${members.length} members`, { slaveId, channelId, members: members.length });

    ensureAvatarDirectory();

    const platformUsersData = [];
    const channelMembersData = [];

    for (const member of members) {
      let avatarPath = null;

      if (member.avatar) {
        const avatarUrl = `https://cdn.discordapp.com/avatars/${member.id}/${member.avatar}.png`;
        const filename = `${member.id}-${member.avatar}.png`;
        avatarPath = await downloadAvatar(avatarUrl, filename, "discord", slaveId);
      }

      platformUsersData.push({
        id: member.id,
        platform: "discord",
        displayName: member.bot ? member.username : member.display_name || member.global_name,
        username: member.username,
        globalName: member.bot ? member.username : member.global_name,
        avatar: avatarPath,
      });

      channelMembersData.push({
        channelId,
        serverId,
        platformId: member.id,
        slaveId,
        platform: "discord",
      });
    }

    await prisma.$transaction(async (tx) => {
      await bulkUpsertPlatformUsers(platformUsersData, tx);
      await bulkUpsertChannelMembers(channelMembersData, tx);
    });

    return {
      count: members.length,
      members: members.map((m) => ({
        id: m.id,
        username: m.username,
        displayName: m.display_name,
        globalName: m.global_name,
        platform: "discord",
      })),
    };
  } catch (err) {
    logger.error("[MemberFetcher] Failed to fetch Discord members", {
      slaveId,
      error: err,
    });
    throw err;
  }
};
```

## Sync berdasarkan izin user

`POST /fetcher/sync-by-user` menjalankan `syncMember` atau `syncMessage` untuk percakapan yang dikembalikan oleh `getPermissionsByUserId`.

```js
async function syncByUser(req, res, next) {
  try {
    const { userId, action } = req.body;

    if (!userId || !action) {
      throw new ResponseError(400, "userId and action are required");
    }

    if (!["syncMember", "syncMessage"].includes(action)) {
      throw new ResponseError(400, "action must be syncMember or syncMessage");
    }

    // Get user permissions to filter channels
    const channels = await getPermissionsByUserId(userId);

    logger.info("[SyncByUser] Channels to sync", { channels });

    if (channels.length === 0) {
      // No channels to sync, set status back to false
      await userService.updateUserSyncStatus(userId, action, false);
      return success(
        res,
        {
          started: false,
          message: "No channels to sync for this user",
          channels: [],
        },
        "No channels available"
      );
    }

    // Set sync status to true
    await userService.updateUserSyncStatus(userId, action, true);

    // Broadcast sync started event for frontend state update
    publishUserSyncStarted(userId, action, channels.length);

    // Process based on action type
    if (action === "syncMember") {
      // Sync member - run in background (service handles completion event)
      fetchMembers(channels, { actorUserId: userId }).catch((err) => {
        logger.error("[SyncByUser] Member sync failed", { userId, error: err });
        logActivityError("SYNC_BY_USER_MEMBER_ERROR", err, { userId, channelsCount: channels.length });
        // Don't send event here - service will send it on completion
      });
    } else if (action === "syncMessage") {
      // Sync message - run in background (service handles status and completion event)
      fetchUnifiedMultichannelForUser(channels, { actorUserId: userId }).catch((err) => {
        logger.error("[SyncByUser] Message sync failed", { userId, error: err });
        logActivityError("SYNC_BY_USER_MESSAGE_ERROR", err, { userId, channelsCount: channels.length });
        // Don't send event here - service will send it on completion
      });
    }

    return success(
      res,
      {
        started: true,
        userId,
        action,
        channelsCount: channels.length,
      },
      `${action} started`
    );
  } catch (err) {
    logger.error("[SyncByUser] Failed", {
      error: err,
      userId: req.body?.userId,
    });
    return next(err);
  }
}
```

## Sync post forum

`POST /discord/forum/sync` menangkap respons `post-data` dan `threads/search` yang dimuat Discord Web. Thread dan pesan pembuka digabung berdasarkan ID thread.

```js
// Navigate to forum channel to get threads from post-data API
const forumUrl = `https://discord.com/channels/${serverId}/${channelId}`;

// Pattern untuk post-data (active) dan threads/search (archived/search)
const gatewayPattern = new RegExp(`/api/v\\d+/channels/${channelId}/(post-data|threads/search)`, "i");

// Accumulator untuk semua threads dari multiple API calls
const allThreadsFromAPI = {};

// Setup listener untuk menangkap responses dari post-data dan threads/search
page.on("response", async (resp) => {
  try {
    const targetUrl = resp.url();
    if (gatewayPattern.test(targetUrl)) {
      const data = await resp.json().catch(() => ({}));

      // 1. Tangkap data threads
      if (data?.threads) {
        if (Array.isArray(data.threads)) {
          // threads/search returns an array
          data.threads.forEach((t) => {
            const existing = allThreadsFromAPI[t.id] || {};
            allThreadsFromAPI[t.id] = {
              ...existing,
              ...t,
              name: t.name || existing.name, // Preserve name if new one is empty
            };
          });
        } else {
          // post-data returns an object
          Object.keys(data.threads).forEach((id) => {
            const t = data.threads[id];
            const existing = allThreadsFromAPI[id] || {};
            allThreadsFromAPI[id] = {
              ...existing,
              ...t,
              name: t.name || existing.name, // Preserve name if new one is empty
            };
          });
        }
      }

      // 2. Tangkap data first_messages (khusus threads/search)
      // ID pesan pembuka sama dengan ID thread di forum
      if (data?.first_messages && Array.isArray(data.first_messages)) {
        data.first_messages.forEach((m) => {
          const threadId = m.channel_id || m.id;
          if (threadId) {
            allThreadsFromAPI[threadId] = {
              ...allThreadsFromAPI[threadId],
              first_message: m,
            };
          }
        });
      }
    }
  } catch (_e) {
    // Ignore parsing errors
  }
});

// Intercept route
await context.route(gatewayPattern, (route) => {
  route.continue();
});

await page.goto(forumUrl, {
  waitUntil: "domcontentloaded",
  timeout: 60000,
});

if ((await page.url()).includes("/login")) {
  throw new ResponseError(401, "discord_login_required");
}

await ensureDiscordAppReady(page);
```

Metadata thread yang sudah dinormalisasi disimpan bersama konten dan attachment pesan pembuka yang ditemukan. Untuk mengambil balasan post, gunakan fetch riwayat dengan ID thread sebagai target.

```js
// Persist thread channels to database
for (const thread of activeThreads) {
  try {
    await persistThreadChannel(
      {
        threadId: thread.id,
        threadName: thread.name,
        channelId: thread.channelId,
        serverId: thread.serverId,
        content: thread.content,
        ownerId: thread.ownerId,
        messageCount: thread.messageCount,
        memberCount: thread.memberCount,
        attachments: thread.attachments,
        archived: thread.archived,
        locked: thread.locked,
        autoArchiveDuration: thread.autoArchiveDuration,
        archiveTimestamp: thread.archiveTimestamp,
        threadCreatedAt: thread.threadCreatedAt,
        lastMessageId: thread.lastMessageId,
        type: thread.type,
      },
      { slaveId, logSource: "ForumSync" }
    );
  } catch (threadErr) {
    logger.error(`[ForumSync] Failed to save thread ${thread.id}:`, threadErr);
  }
}

logger.info(`[ForumSync] Completed: ${activeThreads.length} threads synced for channel ${channelId}`);

return {
  threads: activeThreads,
  count: activeThreads.length,
};
```

## Sync realtime

`POST /discord/realtime-executor/start` menjalankan listener dan executor. `POST /fetcher/realtime` menjalankan listener saja. `startRealtimeSession` memasang listener di tab `realtime`.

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

Di dalam `listenForGatewayEvents`, frame yang sudah didekompresi diparse sebagai JSON. Event yang lolos filter diteruskan ke callback dengan data yang telah dilengkapi.

```js
// Cek apakah ini akhir dari message (zero-allocation suffix check)
if (hasZlibSyncSuffix(payload)) {
  // Flush untuk mendapatkan hasil decompression
  inflator.flush(zlib.Z_SYNC_FLUSH, async () => {
    if (chunksLength === 0) {
      glog.warn("No data after flush");
      return;
    }

    try {
      // Concat once at flush instead of per-chunk
      const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, chunksLength);
      chunks = [];
      chunksLength = 0;

      const text = buffer.toString("utf8");

      glog.debug(`✅ Decompressed ${text.length} chars`);

      const parsed = JSON.parse(text);
      markGatewayFrame({ slaveId: this.userId, op: parsed.op, event: parsed.t, data: parsed.d });

      // Skip noisy events early before any further processing
      if (parsed.op === 11) {
        // Heartbeat ACK — silently skip
        return;
      }
// ...
      if (parsed.op === 0) {
        const { t, d } = parsed;
        const gatewayContext = observers
          ? {
              observationId: randomUUID(),
              slaveId: this.userId,
              sessionGeneration,
              gatewaySequence: parsed.s ?? null,
              socketIdentity,
              receivedAt: new Date(),
            }
          : null;
// ...
        notifyObserver("onRawDispatch", { event: t, data: d, gatewayContext });
// ...
        if (GATEWAY_EVENTS_OF_INTEREST.has(t)) {
          const label = GATEWAY_EVENT_LABEL[t] || "📦";
          const enriched = addAttachmentLinks(d);
// ...
          invokeCallback({ event: t, data: enriched, gatewayContext });
        } else if (t) {
          glog.debug(`Other event: ${t}`);
        }
      }
    } catch (parseError) {
      glog.error(`Parse error`, { error: parseError });
    }
  });
}
```

`handleGatewayEvent` menunggu penyimpanan pesan selesai sebelum meneruskan hasil ke WebSocket aplikasi.

```js
case "MESSAGE_CREATE":
case "MESSAGE_UPDATE": {
  const syncedData = await upsertMessage(slaveId, data, event);
  if (!syncedData) {
    reportOutcome("not_applicable");
    return;
  }
  if (event === "MESSAGE_CREATE" && syncedData.pipelineDuplicate) {
    event = "MESSAGE_UPDATE";
    broadcastEvent = event;
  }
  broadcastPayload = syncedData;
// ...
  processingResult = "processed";
  break;
}
```

`upsertMessage` menyimpan data pesan berdasarkan ID pesan dan `slaveId`.

```js
if (managedAttachments && !hasOwnDataField(data, "attachments")) updateData.attachments = undefined;
const upsertResult = managedAttachments
  ? await persistManagedDiscordMessage({
      create: createData,
      update: updateData,
      policy: { ...managedPolicy, serverId: data.guild_id || null },
    })
  : await prisma.discordMessage.upsert({
      where: { id_slaveId: { id: messageId, slaveId } },
      create: createData,
      update: updateData,
      select: { hide: true },
    });
if (managedAttachments) {
  attachments = upsertResult.attachments || [];
  images = upsertResult.images || [];
  videos = upsertResult.videos || [];
  files = upsertResult.files || [];
  resolvedMessageSnapshots = upsertResult.messageSnapshots;
}
```

Event `platform.gateway` dikirim dengan data hasil pemrosesan. Payload pesan disesuaikan dengan role klien sebelum diterima dashboard.

```js
// Notify all connected clients after DB sync is completed
// Use broadcastEvent which may be THREAD_MESSAGE_* for thread messages
broadcast(
  "platform.gateway",
  { slaveId, event: broadcastEvent, data: broadcastPayload },
  {
    message: "Database sync completed",
    transformPayload: (payload, client) => {
      const nextPayload = { ...payload };
      const shouldSanitizeMessage =
        typeof nextPayload?.event === "string" &&
        (nextPayload.event === "MESSAGE_CREATE" ||
          nextPayload.event === "MESSAGE_UPDATE" ||
          nextPayload.event === "THREAD_MESSAGE_CREATE" ||
          nextPayload.event === "THREAD_MESSAGE_UPDATE");

      if (!shouldSanitizeMessage || !nextPayload?.data) {
        return nextPayload;
      }

      const isAdmin = client?.user?.role === "admin";
      let data = sanitizeMessageReplyVisibility(nextPayload.data, { isAdmin });
      // Per-role attachment view (was missing here): non-admins get the masked copy as
      // `path` with `originalPath` stripped, so the real file is never broadcast to them.
      if (data && Array.isArray(data.attachments)) {
        data = { ...data, attachments: attachmentsForRole(data.attachments, isAdmin) };
      }
      const canViewMarketingAttribution = ["admin", "sales"].includes(client?.user?.role);
      if (!canViewMarketingAttribution && data?.senderAttribution) {
        data = { ...data };
        delete data.senderAttribution;
      }
      if (!isAdmin) data = redactRawContentForNonAdmin(data);
      nextPayload.data = data;

      return nextPayload;
    },
  }
);
```

## Membaca pesan yang sudah tersimpan

`GET /discord/messages` dan `GET /platform/messages` menjalankan `listStoredMessages`. Fungsi memeriksa izin percakapan, mengambil pesan dari Prisma, lalu mengembalikan `nextCursor` untuk halaman selanjutnya.

```js
export async function listStoredMessages({ slaveId, channelId, limit = 50, cursor, userId } = {}) {
  const cursorValue = toBigInt(cursor);
  const cursorConditions = buildCursorConditions(cursorValue);

  await assertChannelOrDmAccess({ userId, channelId, slaveId });
  const role = await getUserRoleForContext(userId);
  const isAdmin = role === "admin";

  // Fire-and-forget: retry any `unchecked` attachments in this channel on fetch
  // (in addition to the 30s cron). Local-path only; never blocks the read.
  reprocessUncheckedForChannel({ slaveId, channelId }).catch(() => {});

  const where = {
    slaveId,
    channelId,
    // Exclude non-delivered outgoing states from the main chat: "pending" (approval or failed)
    // and "sending" (in-flight). Only truly-sent messages appear here.
    status: { notIn: ["pending", "sending"] },
  };

  if (cursorConditions?.length) {
    where.AND = [{ OR: cursorConditions }];
  }

  if (!isAdmin) {
    where.hide = false;
  }

  const messages = await prisma.discordMessage.findMany({
    where,
    orderBy: [{ timestampMs: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    take: limit,
  });

  const normalized = await normalizeMessagesWithAuthors(messages, {
    userId,
    isAdmin,
    slaveId,
  });

  const messagesWithThread = await Promise.all(
    normalized.map(async (msg) => ({
      ...msg,
      thread: await buildThreadData(msg, slaveId, isAdmin),
    }))
  );

  const hasMore = messagesWithThread.length === limit;
  const last = hasMore ? messages[messages.length - 1] : null;
  const lastCursor = last?.timestampMs ?? (last?.createdAt ? BigInt(last.createdAt.getTime()) : null);

  // Fetch read marker for this user
  const marker = await getReadMarker({
    userId,
    slaveId,
    resourceType: "channel", // This service covers both channel and dm messages
    resourceId: channelId,
  });

  // Background: re-run the AI filter for any "unchecked" messages in this page
  // (pending → final broadcast). Fire-and-forget — never blocks the read response.
  reprocessUncheckedMessages(messagesWithThread, { slaveId, channelId });

  return {
    messages: messagesWithThread,
    lastReadMessageId: marker?.lastReadMessageId || null,
    lastReadTimestampMs: marker?.lastReadTimestamp?.toString() || null,
    hasMore,
    nextCursor: lastCursor !== null && lastCursor !== undefined ? String(lastCursor) : null,
  };
}
```
