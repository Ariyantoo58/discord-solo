# Alur kode login dan pemakaian `claude-servers`

## Penjelasan alur

1. **Klien masuk ke gateway.** `x-api-key` memberi akses ke API. Pada Monitask Web, pengguna masuk dengan akun admin atau superadmin, lalu backend Monitask menambahkan `x-api-key` ketika meneruskan request ke gateway.
2. **Gateway menyiapkan akun provider.** Saat akun dibuat, database memberi `id` dan status `pending`. Gateway juga membuat direktori khusus akun dan mencatatnya sebagai `configDir`. ID dipakai untuk mengelola akun, sedangkan `configDir` menghubungkan proses login dengan proses CLI yang nanti menjalankan chat.
3. **Gateway membuka satu percobaan login.** `login/start` mengubah status akun ke `logging_in` dan menjalankan CLI dengan `configDir` akun. Gateway mengembalikan `sessionId`, `url`, dan `expiresAt`. `sessionId` menghubungkan request penyelesaian ke proses CLI yang masih menunggu di instance gateway yang sama.
4. **Pengguna melakukan otorisasi di browser.** Untuk Codex, pengguna memasukkan device code di halaman otorisasi lalu mengirim `sessionId` ke `login/complete`. Untuk Claude, pengguna menerima kode dari browser dan mengirimnya bersama `sessionId`. Gateway meneruskan kode Claude ke stdin CLI.
5. **CLI menyimpan kredensial dan gateway menyelesaikan sesi.** Login CLI yang berhasil membuat sesi `completed` dan akun berstatus `active`. Gateway juga mencoba satu panggilan uji melalui CLI. Untuk menguji kredensial akun secara langsung, jalankan `/check` pada ID akun itu dan periksa hasil probe.
6. **Request chat memakai akun yang sudah login.** Saat `POST /api/v1/chat/completions` masuk, gateway memakai `AI_DEFAULT_PROVIDER` untuk memilih pool akun. Dari pool itu, router memilih akun yang berstatus `active` dengan `isActive: true`. Runner membuka proses CLI baru dan memberikan `configDir` akun melalui `CODEX_HOME` untuk Codex atau `CLAUDE_CONFIG_DIR` untuk Claude. CLI membaca kredensial yang disimpan saat login dan menjalankan request.
7. **Gateway mengembalikan jawaban dan mencatat pemakaian.** Setelah CLI sukses, gateway mengembalikan respons chat dan memperbarui `lastUsedAt` serta statistik akun secara asinkron. Bagian verifikasi memakai satu akun pada instance uji dengan fallback OpenAI dimatikan, lalu memeriksa jawaban chat dan perubahan `lastUsedAt` pada ID akun yang baru login.

```text
Pembuatan akun (pending) → login/start (logging_in) → otorisasi browser
  → login/complete (sesi completed, akun active)
  → chat → CLI membaca kredensial dari configDir → lastUsedAt diperbarui
```

Job file dengan prosesor Claude atau Codex memakai pool akun yang sama. `FILE_PROCESSOR_PROVIDER` menentukan provider job file, sedangkan `AI_DEFAULT_PROVIDER` menentukan provider chat.

## 1. Autentikasi dan pembuatan akun

Router admin dipasang di bawah `/api/v1`. Middleware `auth()` memeriksa API key gateway sebelum request mencapai route. Akun Claude atau Codex kemudian diotorisasi melalui route login tersendiri.

```ts
export function auth(req: Request, _res: Response, next: NextFunction) {
  const key = req.headers["x-api-key"];

  if (!key || key !== appConfig.apiKey) {
    throw new UnauthorizedError("Invalid or missing API key");
  }

  next();
}
```

```ts
router.post(
  "/admin/:provider/accounts/:id/login/start",
  activityLog("LOGIN_START"),
  claudeAccountController.startLogin,
);
router.post(
  "/admin/:provider/accounts/:id/login/complete",
  activityLog("LOGIN_COMPLETE"),
  claudeAccountController.completeLogin,
);
router.post(
  "/admin/:provider/accounts/:id/login/cancel",
  activityLog("LOGIN_CANCEL"),
  claudeAccountController.cancelLogin,
);
```

`POST /api/v1/admin/:provider/accounts` memanggil `createAccount()`. Record Prisma mulai dengan status `pending` dan `isActive: true`. Service membuat direktori per akun dan menyimpan lokasinya sebagai `configDir`.

```ts
await ensureAccountsDir(provider);
const account = await prisma.claudeAccount.create({
  data: {
    provider,
    label: label || null,
    priority,
    configDir: "pending",
  },
});
const configDir = path.join(getProvider(provider).accountsDir, account.id);
await mkdir(configDir, { recursive: true });
return prisma.claudeAccount.update({
  where: { id: account.id },
  data: { configDir },
});
```

## 2. Memulai login CLI

`startLogin(accountId)` membaca akun dan memilih adapter berdasarkan `account.provider`. Adapter menentukan perintah login, environment CLI untuk penyimpanan kredensial, dan runner yang nanti dipakai untuk menjalankan request.

```ts
export const PROVIDERS: Record<ProviderId, ProviderAdapter> = {
  claude: {
    id: "claude",
    cliPath: appConfig.claudeCliPath,
    accountsDir: appConfig.claudeAccountsDir,
    configEnvVar: "CLAUDE_CONFIG_DIR",
    defaultModel: appConfig.claudeModel,
    defaultEffort: appConfig.aiReasoningEffort,
    fallbackToOpenAI: appConfig.claudeFallbackToOpenAI,
    loginArgs: ["auth", "login", "--claudeai"],
    loginNeedsCode: true,
    runOnce: runClaudeCliOnce,
  },
  codex: {
    id: "codex",
    cliPath: appConfig.codexCliPath,
    accountsDir: appConfig.codexAccountsDir,
    configEnvVar: "CODEX_HOME",
    defaultModel: appConfig.codexModel,
    defaultEffort: appConfig.codexReasoningEffort,
    fallbackToOpenAI: appConfig.codexFallbackToOpenAI,
    // Device-code flow: the user enters the one-time code in their browser and
    // the CLI self-completes, so no paste-back to our API (headless-friendly).
    loginArgs: ["login", "--device-auth"],
    loginNeedsCode: false,
    runOnce: runCodexCliOnce,
  },
};
```

`spawnLogin()` meneruskan `configDir` ke `CLAUDE_CONFIG_DIR` atau `CODEX_HOME` sesuai adapter.

```ts
const isWin = process.platform === "win32";
const child = spawn(
  isWin ? "cmd.exe" : adapter.cliPath,
  isWin ? ["/c", adapter.cliPath, ...adapter.loginArgs] : adapter.loginArgs,
  {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      [adapter.configEnvVar]: configDir,
      BROWSER: "echo",
    },
  },
);
```

Controller mengambil ID akun dari URL. Service memeriksa `configDir`, menghentikan sesi sebelumnya untuk akun yang sama, lalu membuat `ClaudeLoginSession` dengan TTL bawaan 300 detik. Proses CLI baru disimpan di `pendingLogins` agar bisa dilanjutkan oleh request berikutnya.

```ts
const startLogin = asyncHandler(async (req: Request, res: Response) => {
  providerOf(req);
  const id = req.params.id as string;
  const result = await claudeLoginService.startLogin(id);
  sendSuccess(res, result, "OAuth URL ready");
});
```

```ts
async function startLogin(accountId: string) {
  const account = await claudeAccountService.getAccount(accountId);
  if (!account.configDir || account.configDir === "pending") {
    throw new AppError(400, "Account configDir not initialized", "VALIDATION_ERROR");
  }
  const adapter = getProvider(account.provider);

  // Kill any existing in-flight session for this account
  for (const [sid, entry] of pendingLogins) {
    if (entry.accountId === accountId) {
      try {
        entry.child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      pendingLogins.delete(sid);
      await prisma.claudeLoginSession.updateMany({
        where: { id: sid, state: { in: ["pending", "url_ready", "code_submitted"] } },
        data: { state: "expired" },
      });
    }
  }

  await claudeAccountService.recordStatusTransition(accountId, "logging_in", "login flow started");

  const session = await prisma.claudeLoginSession.create({
    data: {
      accountId,
      state: "pending",
      expiresAt: new Date(Date.now() + appConfig.claudeLoginSessionTtlSec * 1000),
    },
  });

  const handle = spawnLogin(adapter, account.configDir);
  pendingLogins.set(session.id, {
    accountId,
    provider: adapter.id,
    child: handle.child,
    stdin: handle.stdin,
    getStdout: handle.getStdout,
    getStderr: handle.getStderr,
    exitPromise: handle.exitPromise,
  });

  const info = await waitForUrl(handle, appConfig.claudeLoginUrlTimeoutSec * 1000);
  if (!info) {
    try {
      handle.child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    pendingLogins.delete(session.id);
    await prisma.claudeLoginSession.update({
      where: { id: session.id },
      data: { state: "failed", errorMsg: "Timeout waiting for OAuth URL" },
    });
    await claudeAccountService.recordStatusTransition(accountId, "error", "Failed to obtain OAuth URL");
    throw new AppError(
      504,
      "Timed out waiting for CLI OAuth URL",
      "CLI_LOGIN_TIMEOUT",
      "Timed out waiting for authentication URL",
    );
  }

  const updated = await prisma.claudeLoginSession.update({
    where: { id: session.id },
    data: {
      state: "url_ready",
      oauthUrl: info.url,
      pid: handle.child.pid ?? null,
    },
  });

  return {
    sessionId: updated.id,
    url: updated.oauthUrl,
    // Device-code flow (Codex): the user enters this in the browser. null for Claude.
    userCode: info.userCode,
    needsCode: adapter.loginNeedsCode,
    expiresAt: updated.expiresAt,
  };
}
```

`waitForUrl()` membaca output CLI sampai URL ditemukan dan mengambil device code jika sudah tersedia. Bawaan waktu tunggu URL adalah 60 detik.

```ts
async function waitForUrl(
  handle: ReturnType<typeof spawnLogin>,
  timeoutMs: number,
): Promise<{ url: string; userCode: string | null } | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const combined = stripAnsi(`${handle.getStdout()}\n${handle.getStderr()}`);
    const match = combined.match(AUTH_URL_REGEX) || combined.match(URL_REGEX);
    if (match) {
      const codeMatch = combined.match(DEVICE_CODE_REGEX);
      return { url: match[1], userCode: codeMatch ? codeMatch[1] : null };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}
```

| Provider | Tindakan di browser | Body untuk `login/complete` |
| --- | --- | --- |
| Codex | Buka `url`, masuk ke akun ChatGPT, masukkan `userCode`, dan setujui otorisasi. | `{ "sessionId": "…" }` |
| Claude | Buka `url`, masuk ke akun Claude, setujui otorisasi, lalu salin kode yang diberikan. | `{ "sessionId": "…", "code": "…" }` |

`userCode` berasal dari output CLI. Jika hasil `login/start` sudah berisi URL tetapi `userCode` masih `null`, service belum menangkap kode saat membaca output tersebut.

## 3. Menyelesaikan login

Controller memvalidasi `sessionId` sebagai UUID dan menerima `code` sebagai field opsional pada schema. Service mewajibkan kode untuk Claude. PostgreSQL menyimpan record sesi, sedangkan handle subprocess hidup di memori gateway. Karena itu, `login/start` dan `login/complete` perlu mencapai instance yang sama.

```ts
export const completeLoginSchema = z.object({
  sessionId: z.string().uuid(),
  // Optional: required for Claude (paste-back), omitted for Codex (device-code
  // redirect). The login service enforces "required" per provider.
  code: z.string().min(1).max(500).optional(),
});
```

```ts
const completeLogin = asyncHandler(async (req: Request, res: Response) => {
  providerOf(req);
  const { sessionId, code } = completeLoginSchema.parse(req.body);
  const result = await claudeLoginService.completeLogin(sessionId, code);
  sendSuccess(res, result, "Login completed");
});
```

Service mengecek bahwa sesi ada, proses masih tersedia, dan TTL belum terlewati. Sesudah state menjadi `code_submitted`, Claude menerima kode otorisasi lewat stdin. Untuk Codex, CLI menyelesaikan device login setelah browser memberikan persetujuan. Service menunggu exit hingga 30 detik untuk Claude atau 180 detik untuk Codex.

```ts
async function completeLogin(sessionId: string, code?: string | null) {
  const entry = pendingLogins.get(sessionId);
  const session = await prisma.claudeLoginSession.findUnique({ where: { id: sessionId } });
  if (!session) throw new AppError(404, "Login session not found", "NOT_FOUND");
  if (!entry) {
    await prisma.claudeLoginSession.update({
      where: { id: sessionId },
      data: { state: "expired", errorMsg: "Process gone" },
    });
    throw new AppError(410, "Login session no longer active (process expired)", "SESSION_EXPIRED");
  }
  if (session.expiresAt < new Date()) {
    try {
      entry.child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    pendingLogins.delete(sessionId);
    await prisma.claudeLoginSession.update({
      where: { id: sessionId },
      data: { state: "expired" },
    });
    throw new AppError(410, "Login session expired", "SESSION_EXPIRED");
  }

  const adapter = getProvider(entry.provider);

  await prisma.claudeLoginSession.update({
    where: { id: sessionId },
    data: { state: "code_submitted" },
  });

  if (adapter.loginNeedsCode) {
    // Claude: paste the OAuth code back into the CLI on stdin.
    if (!code?.trim()) {
      throw new AppError(400, "code is required for this provider", "VALIDATION_ERROR");
    }
    try {
      entry.stdin.write(`${code}\n`);
    } catch (err) {
      throw new AppError(502, `Failed to submit code: ${(err as Error).message}`, "CLI_LOGIN_FAILED");
    }
  }
  // Codex: nothing to submit — the device-code flow self-completes once the user
  // authorizes in the browser; we just wait for the CLI to exit.

  // Codex may need the user to authorize in-browser first, so allow a longer wait.
  const waitMs = adapter.loginNeedsCode ? 30000 : 180000;
  const timeout = new Promise<{ code: number; stdout: string; stderr: string }>((r) =>
    setTimeout(() => r({ code: -2, stdout: entry.getStdout(), stderr: entry.getStderr() }), waitMs),
  );
  const exit = await Promise.race([entry.exitPromise, timeout]);

  if (exit.code === -2) {
    // Still pending — leave the child running so a follow-up call can complete it.
    throw new AppError(
      408,
      "Login not completed yet; authorize in the browser then retry",
      "CLI_LOGIN_PENDING",
      "Authentication is still pending",
    );
  }
```

CLI menyimpan kredensial di direktori yang diterima saat `spawnLogin()`. Setelah exit, gateway menghapus handle dari memori. Exit yang berhasil dilanjutkan dengan probe melalui `adapter.runOnce()` memakai `configDir` yang sama. Probe yang gagal dicatat sebagai warning. Exit CLI yang berhasil tetap membuat akun berstatus `active` dan sesi menjadi `completed`. Email dari proses atau probe hanya dicatat jika terdeteksi.

```ts
  pendingLogins.delete(sessionId);

  if (exit.code !== 0) {
    await prisma.claudeLoginSession.update({
      where: { id: sessionId },
      data: { state: "failed", errorMsg: stripAnsi(exit.stderr || exit.stdout || "").slice(-1000) },
    });
    await claudeAccountService.recordStatusTransition(session.accountId, "error", "Login failed");
    throw new AppError(
      502,
      `AI service login failed: ${stripAnsi(exit.stderr || exit.stdout || "").slice(-300)}`,
      "CLI_LOGIN_FAILED",
      "Authentication login failed",
    );
  }

  // Probe identity + confirm session works
  let email: string | null = null;
  const stdoutEmail = stripAnsi(exit.stdout || "").match(EMAIL_REGEX);
  if (stdoutEmail) email = stdoutEmail[0];

  const account = await claudeAccountService.getAccount(session.accountId);
  try {
    const probe = await adapter.runOnce(
      { messages: [{ role: "user", content: "Reply with exactly: OK" }] },
      { configDir: account.configDir },
    );
    const probeText =
      (probe as { choices?: { message?: { content?: string } }[] })?.choices?.[0]?.message?.content || "";
    if (!email) {
      const m = probeText.match(EMAIL_REGEX);
      if (m) email = m[0];
    }
  } catch (err) {
    logger.warn({ msg: "[CliLogin] Probe after login failed", error: (err as Error).message });
  }

  await prisma.claudeAccount.update({
    where: { id: session.accountId },
    data: { email: email || account.email },
  });
  await claudeAccountService.recordStatusTransition(session.accountId, "active", "login complete");
  await prisma.claudeLoginSession.update({
    where: { id: sessionId },
    data: { state: "completed" },
  });

  return { status: "active", email: email || account.email };
}
```

| Kejadian | Hasil |
| --- | --- |
| Batas tunggu URL habis | `504 CLI_LOGIN_TIMEOUT`. Sesi `failed`, akun `error`. |
| ID sesi tidak ditemukan | `404 NOT_FOUND`. |
| Sesi kedaluwarsa atau proses hilang | `410 SESSION_EXPIRED`. Klien perlu memulai sesi baru. |
| CLI belum selesai saat batas tunggu `login/complete` habis | `408 CLI_LOGIN_PENDING`. Proses tetap berjalan. Setelah otorisasi, klien dapat memakai `sessionId` yang sama selama masih berlaku. |
| CLI keluar dengan kode gagal | `502 CLI_LOGIN_FAILED`. Sesi `failed`, akun `error`. |

`login/cancel` menggunakan `sessionId` untuk menghentikan proses yang masih ada dan mencatat pembatalan.

```ts
async function cancelLogin(sessionId: string) {
  const entry = pendingLogins.get(sessionId);
  if (entry) {
    try {
      entry.child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    pendingLogins.delete(sessionId);
  }
  const session = await prisma.claudeLoginSession.findUnique({ where: { id: sessionId } });
  if (!session) throw new AppError(404, "Login session not found", "NOT_FOUND");
  await prisma.claudeLoginSession.update({
    where: { id: sessionId },
    data: { state: "failed", errorMsg: "Cancelled by admin" },
  });
  await claudeAccountService.recordStatusTransition(session.accountId, "error", "Login cancelled");
  return { cancelled: true };
}
```

### Jalur login Codex dari Monitask Web

Saat tombol **Login** ditekan, halaman meminta sesi dan menyimpan respons agar dialog dapat menampilkan URL dan device code. Setelah pengguna melakukan otorisasi, tombol **Saya sudah login** memanggil `completeLogin()`. Handler dialog menunggu request ini untuk menutup dialog dan memuat ulang data.

```ts
const handleStartLogin = async (account: CodexAccount) => {
	setStartingLoginId(account.id);
	try {
		const session = await codexAccountService.startLogin(account.id);
		setLoginAccount(account);
		setLoginSession(session);
	} catch (error) {
		toast.error(errorMessage(error, "Gagal memulai login Codex"));
		void loadData();
	} finally {
		setStartingLoginId(null);
	}
};
```

```ts
async function startLogin(id: string): Promise<CodexLoginSession> {
	const response = await axiosInstance.post(
		`${basePath}/accounts/${id}/login/start`,
	);
	return codexLoginSessionSchema.parse(response.data.data);
}

async function completeLogin(
	id: string,
	sessionId: string,
): Promise<{ status: string; email?: string | null }> {
	const response = await axiosInstance.post(
		`${basePath}/accounts/${id}/login/complete`,
		{ sessionId },
	);
	return response.data.data;
}
```

`basePath` di klien adalah `/api/v1/ai/codex` pada backend Monitask. `CodexAccountsController` memeriksa JWT dan role admin atau superadmin. Backend membentuk URL admin Codex dari ID akun, lalu meneruskan request dengan `x-api-key` dari `AI_SERVICE_API_KEY`.

```ts
private accountPath(id?: string) {
  return `/api/v1/admin/codex/accounts${id ? `/${encodeURIComponent(id)}` : ''}`;
}
```

```ts
@Post('accounts/:id/login/start')
@ApiOperation({ summary: 'Start Codex device-code login' })
startLogin(@Param('id', ParseUUIDPipe) id: string) {
  return this.ai.request(`${this.accountPath(id)}/login/start`, { method: 'POST' });
}

@Post('accounts/:id/login/complete')
@ApiOperation({ summary: 'Complete Codex device-code login after browser authorization' })
completeLogin(@Param('id', ParseUUIDPipe) id: string, @Body() body: CodexLoginSessionDto) {
  return this.ai.request(`${this.accountPath(id)}/login/complete`, { method: 'POST', body });
}
```

```ts
const response = await fetch(this.endpoint(path, options.query), {
  method: options.method ?? 'GET',
  headers: {
    'x-api-key': this.apiKey,
    ...(options.requestId ? { 'x-request-id': options.requestId } : {}),
    ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
  },
  body: options.body === undefined ? undefined : JSON.stringify(options.body),
  signal: controller.signal,
});
```

## 4. Memakai akun untuk chat

`POST /api/v1/chat/completions` memvalidasi payload. Controller memanggil `callOpenAI()` untuk respons JSON atau `streamOpenAI()` jika `stream` bernilai `true`. Nama `callOpenAI()` dipakai untuk fungsi yang memilih adapter Claude atau Codex berdasarkan `AI_DEFAULT_PROVIDER` dan menjalankan fallback OpenAI SDK jika berlaku.

```ts
export async function callOpenAI(
  payload: ChatCompletionRequest,
  signal?: AbortSignal | null,
): Promise<ChatCompletionResponse> {
  const providerId = appConfig.aiDefaultProvider as ProviderId;
  const provider = getProvider(providerId);

  const hasImage = hasImageContent(payload.messages as unknown[]);
  // Codex handles vision natively (via `--image`); Claude only when explicitly
  // configured to. Otherwise vision falls back to the OpenAI SDK.
  const providerHandlesVision = providerId === "codex" || (providerId === "claude" && appConfig.claudeHandlesVision);
  const preferOpenAIVision = hasImage && !providerHandlesVision;

  const openAIPayload = { ...payload, model: appConfig.aiModel };

  if (preferOpenAIVision) {
    return callOpenAIDirect(openAIPayload, signal);
  }

  try {
    return await routeCliAccount(
      providerId,
      async (account) => {
        const completion = await provider.runOnce(payload, { configDir: account.configDir, signal });
        return {
          value: completion,
          usage: {
            tokensIn: completion.usage?.prompt_tokens ?? 0,
            tokensOut: completion.usage?.completion_tokens ?? 0,
          },
        };
      },
      { context: "chat.completions" },
    );
  } catch (err) {
    if (!provider.fallbackToOpenAI || !isFallbackable(err)) {
      throw err;
    }
    logger.warn({ msg: "[AiClient] CLI provider failed; falling back to OpenAI", error: (err as Error).message });
    return callOpenAIDirect(openAIPayload, signal);
  }
}
```

`routeCliAccount()` mengambil akun dengan query berikut. Akun yang belum pernah dipakai berada di urutan pertama, lalu akun dengan `lastUsedAt` paling lama. `priority` menentukan urutan ketika waktunya sama.

```ts
async function pickActiveAccountsSorted(provider?: ProviderId) {
  return prisma.claudeAccount.findMany({
    where: {
      ...(provider ? { provider } : {}),
      isActive: true,
      status: "active",
      configDir: { not: "pending" },
    },
    orderBy: [{ lastUsedAt: { sort: "asc", nulls: "first" } }, { priority: "desc" }],
  });
}
```

Saat callback dieksekusi, `routeCliAccount()` memberikan `id` dan `configDir` akun terpilih. Di tingkat subprocess Codex, runner meneruskan nilai tersebut sebagai `CODEX_HOME`. Subprocess Claude memakai direktori akun sebagai `CLAUDE_CONFIG_DIR`. Inilah penghubung antara login awal dan setiap request berikutnya.

```ts
const env = { ...process.env, CODEX_HOME: configDir || appConfig.codexAccountsDir, BROWSER: "echo" };
const isWin = process.platform === "win32";
const child = spawn(
  isWin ? "cmd.exe" : appConfig.codexCliPath,
  isWin ? ["/c", appConfig.codexCliPath, ...args] : args,
  { stdio: ["pipe", "pipe", "pipe"], env },
);
```

```ts
const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir || appConfig.claudeConfigDir };
const isWin = process.platform === "win32";
const child = spawn(
  isWin ? "cmd.exe" : appConfig.claudeCliPath,
  isWin ? ["/c", appConfig.claudeCliPath, ...args] : args,
  { stdio: ["pipe", "pipe", "pipe"], env, ...(workdir ? { cwd: workdir } : {}) },
);
```

Kegagalan sementara dapat diulang pada akun yang sama. Kegagalan autentikasi atau kuota menandai akun `expired` atau `rate_limited`, lalu router mencoba akun berikutnya. Jika CLI berhasil, runner mem-parsing output menjadi `chat.completion`. Router mengembalikan hasil dan menjadwalkan pembaruan pemakaian untuk ID akun yang menghasilkan respons.

```ts
const result = await run({ id: account.id, configDir: account.configDir });
if (result.usage) {
  void claudeAccountService.bumpUsage(account.id, result.usage).catch((error: unknown) =>
    logger.warn({
      msg: "[CliAccountRouter] bumpUsage failed",
      provider: providerId,
      context,
      accountId: account.id,
      error: (error as Error).message,
    }),
  );
}
return result.value;
```

```ts
await prisma.claudeAccount.update({
  where: { id: accountId },
  data: {
    lastUsedAt: now,
    lastSuccessAt: now,
    ...(expired
      ? { windowStart: now, windowRequests: 1, windowTokens: tokensIn + tokensOut }
      : {
          windowRequests: { increment: 1 },
          windowTokens: { increment: tokensIn + tokensOut },
        }),
  },
});
```

`chatCompletion()` membungkus hasil JSON dengan `sendSuccess()`. Klien membaca teks jawaban di `data.choices[0].message.content` dan statistik respons di `data.usage`.

```ts
const result = await callOpenAI(parsed.data);
sendSuccess(res, result);
```

Untuk streaming, `onDelta()` menandai stream sebagai `committed` setelah konten atau reasoning pertama dikirim. Router memakai `canRetry: () => !committed`. Mode `full` menampung jawaban hingga selesai sehingga retry dan fallback tetap tersedia.

```ts
let committed = false;
const onDelta: OnDelta = ({ content, reasoning }) => {
  const delta: { content?: string; reasoning_content?: string } = {};
  if (content) delta.content = content;
  if (reasoning) delta.reasoning_content = reasoning;
  // Only mark the turn committed once a byte is actually written: an empty
  // delta must not disable the multi-account / OpenAI fallback for nothing.
  if (delta.content || delta.reasoning_content) {
    committed = true;
    writeSseData(res, buildChunk(delta));
  }
};
// In delta mode the runners stream via onDelta; in full mode they buffer
// (onDelta undefined) and we emit the assembled answer once, below.
const streamDelta = fullMode ? undefined : onDelta;
```

## 5. Verifikasi dari login hingga request pertama

Jalankan contoh PowerShell ini pada instance uji yang sudah terhubung ke PostgreSQL dan memiliki CLI provider. Gunakan satu akun yang eligible dan jalankan pengujian tanpa traffic lain agar perubahan statistik bisa dikaitkan ke request ini. Set `AI_DEFAULT_PROVIDER=codex` dan `CODEX_FALLBACK_TO_OPENAI=false` untuk Codex. Untuk Claude, set `AI_DEFAULT_PROVIDER=claude` dan `CLAUDE_FALLBACK_TO_OPENAI=false`. Sesuaikan port dengan gateway yang dipakai.

### Buat akun dan minta URL login

```powershell
$base = 'http://localhost:3000'
$provider = 'codex' # Gunakan 'claude' untuk menguji Claude.
$headers = @{ 'x-api-key' = Read-Host 'API_KEY gateway' }
$json = 'application/json'

$capabilities = (Invoke-RestMethod -Uri "$base/api/v1/capabilities" -Headers $headers).data
if ($capabilities.defaultProvider -ne $provider -or $capabilities.fallbackToOpenAI) {
  throw 'Sesuaikan provider dan matikan fallback OpenAI pada instance uji.'
}

$accountsUrl = "$base/api/v1/admin/$provider/accounts"
$account = (Invoke-RestMethod -Method Post -Uri $accountsUrl -Headers $headers -ContentType $json -Body '{"label":"uji login"}').data
$accountUrl = "$accountsUrl/$($account.id)"
$session = (Invoke-RestMethod -Method Post -Uri "$accountUrl/login/start" -Headers $headers).data
$session | Select-Object url, userCode, needsCode, expiresAt
```

Buka `url` di browser dan selesaikan otorisasi sebelum `expiresAt`. Jalankan langkah berikutnya dari terminal yang sama. Untuk Codex, masukkan `userCode` di browser. Untuk Claude, salin kode dari browser saat prompt PowerShell muncul.

### Selesaikan sesi dan uji akun secara langsung

```powershell
$completeBody = @{ sessionId = $session.sessionId }
if ($session.needsCode) {
  $completeBody['code'] = Read-Host 'Kode otorisasi Claude'
}

$login = (Invoke-RestMethod -Method Post -Uri "$accountUrl/login/complete" -Headers $headers -ContentType $json -Body ($completeBody | ConvertTo-Json)).data
if ($login.status -ne 'active') { throw 'Login belum aktif.' }

$check = (Invoke-RestMethod -Method Post -Uri "$accountUrl/check" -Headers $headers).data
if ($check.status -ne 'active' -or $check.health -eq 'degraded') {
  throw "Probe CLI gagal. Status akun: $($check.status). $($check.error)"
}

$before = (Invoke-RestMethod -Uri $accountUrl -Headers $headers).data
if ($before.provider -ne $provider -or !$before.isActive -or $before.status -ne 'active') {
  throw 'Akun belum eligible untuk chat.'
}
```

`POST …/check` memanggil runner untuk ID akun itu secara langsung. Hasil `health: "degraded"` berarti probe gagal meski respons bisa melaporkan `status: "active"`. Probe login dan `/check` menjalankan CLI lewat adapter, sehingga pencatatan `lastUsedAt` melalui router baru dipicu oleh request penggunaan seperti chat.

```ts
await adapter.runOnce(
  { messages: [{ role: "user", content: "Reply with exactly: PING_OK" }] },
  { configDir: account.configDir },
);
```

### Kirim chat dan cek bukti pemakaian akun

```powershell
$chatBody = @{
  messages = @(@{ role = 'user'; content = 'Balas dengan kata OK.' })
} | ConvertTo-Json -Depth 5
$chat = (Invoke-RestMethod -Method Post -Uri "$base/api/v1/chat/completions" -Headers $headers -ContentType $json -Body $chatBody).data
$reply = $chat.choices[0].message.content
if ([string]::IsNullOrWhiteSpace($reply)) { throw 'Chat tidak menghasilkan jawaban.' }

for ($attempt = 0; $attempt -lt 10; $attempt++) {
  $after = (Invoke-RestMethod -Uri $accountUrl -Headers $headers).data
  if ($after.lastUsedAt -and $after.lastUsedAt -ne $before.lastUsedAt) { break }
  Start-Sleep -Milliseconds 500
}
if (!$after.lastUsedAt -or $after.lastUsedAt -eq $before.lastUsedAt) {
  throw 'Respons diterima, tetapi pemakaian akun ini belum tercatat.'
}

[pscustomobject]@{
  accountId      = $after.id
  provider       = $after.provider
  reply          = $reply
  model          = $chat.model
  lastUsedBefore = $before.lastUsedAt
  lastUsedAfter  = $after.lastUsedAt
  windowRequests = $after.windowRequests
}
```

Respons chat dan perubahan `lastUsedAt` pada ID akun yang sama menunjukkan bahwa gateway berhasil menggunakan akun yang baru login. `bumpUsage()` berjalan secara asinkron, sehingga contoh mengulang pembacaan akun sebentar setelah respons chat. `windowRequests` bertambah dalam jendela aktif atau dimulai lagi dari 1 saat jendela diperbarui.

## 6. Memakai akun untuk job file

`POST /api/v1/files/jobs` menerima upload multipart. Service menentukan prosesor berdasarkan tipe file dan `FILE_PROCESSOR_PROVIDER`, lalu mencatat job baru sebagai `queued`. Controller memberi tahu worker dan mengembalikan HTTP `202`.

```ts
async function createJob(req: Request, res: Response): Promise<void> {
  const result = await fileJobService.createFromRequest(req);
  res.locals.activityMeta = {
    jobId: result.job.id,
    originalName: result.job.originalName,
    inputMime: result.job.inputMime,
    inputBytes: result.job.inputBytes,
    reused: result.reused,
  };
  fileJobWorker.notify();
  sendSuccess(res, result.job, result.reused ? "Existing idempotent job returned" : "File job accepted", 202);
}
```

Worker mengambil job dari antrean dan mengubah statusnya ke `processing`. Prosesor Claude dan Codex memakai `routeCliAccount()` yang sama dengan chat. Berikut bagian callback prosesor Codex yang memakai direktori akun terpilih.

```ts
const stdout = await spawnCodexCli(prompt, {
  model: appConfig.codexModel,
  effort: appConfig.codexReasoningEffort,
  timeoutMs: appConfig.fileProcessing.timeoutMs,
  configDir: account.configDir,
  workdir: workDir,
  lastMessageFile: lastMessagePath,
  images: isImage ? [inputPath] : [],
  developerInstructions: CODEX_FILE_INSTRUCTIONS,
  sandbox: "workspace-write",
  signal: context.signal,
});
```

Worker kemudian memvalidasi hasil dan menyimpannya sebagai artefak. Jika isi file sama dengan input, status menjadi `unchanged`. Klien membaca status melalui `GET /api/v1/files/jobs/:id` dan mengambil artefak lewat `GET /api/v1/files/jobs/:id/output` saat status `processed` atau `unchanged`.

```ts
const result = await processor.process({
  jobId: job.id,
  prompt: job.prompt,
  inputPath: job.inputPath,
  outputPath: fileStorageService.partialOutputPath(job.id),
  originalName: job.originalName,
  inputMime: job.inputMime,
  outputFormat: options.outputFormat,
  preserveLayout: options.preserveLayout,
  signal: controller.signal,
});
const validated = await validateProcessorOutput(result.outputPath, job.inputSha256, result.outputMime);
const outputPath = await fileStorageService.promoteOutput(result.outputPath, job.id);
const status = validated.changed ? result.status : "unchanged";
```
