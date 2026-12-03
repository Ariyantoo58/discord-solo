# Sign-in and account usage in `claude-servers`

## How requests flow

1. **The client authenticates to the gateway.** The `x-api-key` header grants API access. Monitask Web users sign in as admins or superadmins. The Monitask backend adds `x-api-key` when forwarding requests to the gateway.
2. **The gateway provisions a provider account.** The database assigns an `id` and sets the account to `pending`. The gateway creates an account-specific directory and records it as `configDir`. The ID identifies the account, and `configDir` connects the sign-in process to the CLI that later handles chat.
3. **The gateway starts a sign-in attempt.** `login/start` sets the account to `logging_in` and launches the CLI using its `configDir`. The response contains `sessionId`, `url`, and `expiresAt`. `sessionId` links completion to the process waiting on the same gateway instance.
4. **The user authorizes access in the browser.** For Codex, the user enters the device code on the authorization page, then sends `sessionId` to `login/complete`. For Claude, the user submits the code from the browser together with `sessionId`. The gateway writes the Claude code to the CLI's stdin.
5. **The CLI stores credentials and the gateway completes the session.** Successful sign-in makes the session `completed` and the account `active`. The gateway also tries one CLI probe. To test the credentials directly, call `/check` for that account ID and inspect the probe result.
6. **Chat uses an authenticated account.** On `POST /api/v1/chat/completions`, the gateway selects the account pool using `AI_DEFAULT_PROVIDER`. The router chooses an account with status `active` and `isActive: true`. The runner launches a new CLI process and supplies `configDir` through `CODEX_HOME` for Codex or `CLAUDE_CONFIG_DIR` for Claude. The CLI reads the credentials saved during sign-in and carries out the request.
7. **The gateway returns the answer and records usage.** After CLI success, the gateway returns the chat response and updates `lastUsedAt` and account statistics asynchronously. The verification uses a single account on a test instance with OpenAI fallback disabled, then checks the answer and the change to `lastUsedAt` on that account ID.

```text
Account creation (pending) → login/start (logging_in) → browser authorization
  → login/complete (session completed, account active)
  → chat → CLI reads credentials from configDir → lastUsedAt updates
```

File jobs processed by Claude or Codex use the same account pool. `FILE_PROCESSOR_PROVIDER` selects the file-job provider, and `AI_DEFAULT_PROVIDER` selects the chat provider.

## 1. Authenticate and create an account

The admin router is mounted under `/api/v1`. The `auth()` middleware checks the gateway API key before the request reaches the route. Dedicated sign-in routes authorize Claude and Codex accounts.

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

`POST /api/v1/admin/:provider/accounts` calls `createAccount()`. The Prisma record starts with status `pending` and `isActive: true`. The service creates a directory for the account and saves it as `configDir`.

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

## 2. Start CLI sign-in

`startLogin(accountId)` loads the account and selects an adapter using `account.provider`. The adapter specifies the sign-in command, the CLI environment for credential storage, and the runner for subsequent requests.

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

`spawnLogin()` passes `configDir` as `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, depending on the adapter.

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

The controller reads the account ID from the URL. The service checks `configDir`, stops any prior session for the same account, and creates a `ClaudeLoginSession` with a default TTL of 300 seconds. `pendingLogins` holds the new CLI process for the next request.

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

`waitForUrl()` reads CLI output until it finds the URL and captures the device code when available. The default URL timeout is 60 seconds.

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

| Provider | Browser action | `login/complete` body |
| --- | --- | --- |
| Codex | Open `url`, sign in to ChatGPT, enter `userCode`, and authorize access. | `{ "sessionId": "…" }` |
| Claude | Open `url`, sign in to Claude, authorize access, and copy the provided code. | `{ "sessionId": "…", "code": "…" }` |

`userCode` comes from CLI output. When `login/start` returns a URL and `userCode` is still `null`, the service has yet to capture the code.

## 3. Complete sign-in

The controller validates `sessionId` as a UUID and accepts `code` as an optional schema field. The service requires a code for Claude. PostgreSQL stores the session record, and the subprocess handle lives in gateway memory. Both `login/start` and `login/complete` must reach the same instance.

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

The service checks that the session exists, the process is available, and the TTL has not expired. Once the state becomes `code_submitted`, Claude receives the authorization code through stdin. For Codex, the CLI completes device sign-in after browser approval. The service waits up to 30 seconds for Claude or 180 seconds for Codex to exit.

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

The CLI stores credentials in the directory passed to `spawnLogin()`. On exit, the gateway removes the subprocess handle from memory. A successful exit triggers a probe via `adapter.runOnce()` using the same `configDir`. A failed probe is logged as a warning. A successful CLI exit sets the account to `active` and session to `completed`. The gateway records the email when it can find it in process or probe output.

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

| Event | Result |
| --- | --- |
| URL wait timed out | `504 CLI_LOGIN_TIMEOUT`. Session is `failed` and account is `error`. |
| Session ID is unknown | `404 NOT_FOUND`. |
| Session expired or process is missing | `410 SESSION_EXPIRED`. The client must start a new session. |
| CLI still running when `login/complete` timed out | `408 CLI_LOGIN_PENDING`. The process keeps running. After authorization, the client can reuse `sessionId` while it remains valid. |
| CLI exited with a failure code | `502 CLI_LOGIN_FAILED`. Session is `failed` and account is `error`. |

`login/cancel` uses `sessionId` to stop a process that is still running and record the cancellation.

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

### Codex sign-in from Monitask Web

When the user selects **Login**, the page requests a session and stores the response so the dialog can show the URL and device code. After browser authorization, the button to confirm sign-in calls `completeLogin()`. The dialog waits for the request before closing and reloading account data.

```ts
const handleStartLogin = async (account: CodexAccount) => {
	setStartingLoginId(account.id);
	try {
		const session = await codexAccountService.startLogin(account.id);
		setLoginAccount(account);
		setLoginSession(session);
	} catch (error) {
		toast.error(errorMessage(error, "Could not start Codex sign-in"));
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

The client's `basePath` is `/api/v1/ai/codex` on the Monitask backend. `CodexAccountsController` checks the JWT and verifies an admin or superadmin role. The backend builds the Codex admin URL from the account ID and forwards the request with `x-api-key` from `AI_SERVICE_API_KEY`.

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

## 4. Use the account for chat

`POST /api/v1/chat/completions` validates the payload. The controller calls `callOpenAI()` for JSON or `streamOpenAI()` when `stream` is `true`. `callOpenAI()` selects the Claude or Codex adapter using `AI_DEFAULT_PROVIDER` and uses the OpenAI SDK fallback when applicable.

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

`routeCliAccount()` selects accounts using this query. Unused accounts come first, followed by those with the oldest `lastUsedAt`. `priority` resolves ties.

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

When the callback runs, `routeCliAccount()` passes the selected account's `id` and `configDir`. The Codex runner passes the directory as `CODEX_HOME` to the subprocess. Claude uses it as `CLAUDE_CONFIG_DIR`. Every subsequent request uses the directory populated during sign-in.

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

Transient failures can retry on the same account. Authentication and quota failures mark the account `expired` or `rate_limited`, respectively, and the router tries the next account. On success, the runner parses CLI output into `chat.completion`. The router returns the result and schedules a usage update for the account that answered.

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

`chatCompletion()` wraps the JSON result with `sendSuccess()`. The client reads the answer at `data.choices[0].message.content` and usage at `data.usage`.

```ts
const result = await callOpenAI(parsed.data);
sendSuccess(res, result);
```

For streaming, `onDelta()` marks the stream `committed` after sending the first content or reasoning. The router uses `canRetry: () => !committed`. `full` mode buffers the answer until completion so retries and fallback remain available.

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

## 5. Verify sign-in through the first request

Run these PowerShell examples against a test instance connected to PostgreSQL and equipped with the provider CLI. Use one eligible account and run without other traffic so usage changes can be attributed to this request. For Codex, set `AI_DEFAULT_PROVIDER=codex` and `CODEX_FALLBACK_TO_OPENAI=false`. For Claude, set `AI_DEFAULT_PROVIDER=claude` and `CLAUDE_FALLBACK_TO_OPENAI=false`. Adjust the port to match the gateway.

### Create an account and request the sign-in URL

```powershell
$base = 'http://localhost:3000'
$provider = 'codex' # Use 'claude' to test Claude.
$headers = @{ 'x-api-key' = Read-Host 'Gateway API key' }
$json = 'application/json'

$capabilities = (Invoke-RestMethod -Uri "$base/api/v1/capabilities" -Headers $headers).data
if ($capabilities.defaultProvider -ne $provider -or $capabilities.fallbackToOpenAI) {
  throw 'Select the provider and disable OpenAI fallback on the test instance.'
}

$accountsUrl = "$base/api/v1/admin/$provider/accounts"
$account = (Invoke-RestMethod -Method Post -Uri $accountsUrl -Headers $headers -ContentType $json -Body '{"label":"sign-in test"}').data
$accountUrl = "$accountsUrl/$($account.id)"
$session = (Invoke-RestMethod -Method Post -Uri "$accountUrl/login/start" -Headers $headers).data
$session | Select-Object url, userCode, needsCode, expiresAt
```

Open `url` in the browser and authorize access before `expiresAt`. Continue in the same terminal. For Codex, enter `userCode` in the browser. For Claude, copy the browser code when PowerShell prompts for it.

### Complete the session and probe the account

```powershell
$completeBody = @{ sessionId = $session.sessionId }
if ($session.needsCode) {
  $completeBody['code'] = Read-Host 'Claude authorization code'
}

$login = (Invoke-RestMethod -Method Post -Uri "$accountUrl/login/complete" -Headers $headers -ContentType $json -Body ($completeBody | ConvertTo-Json)).data
if ($login.status -ne 'active') { throw 'Sign-in is not active.' }

$check = (Invoke-RestMethod -Method Post -Uri "$accountUrl/check" -Headers $headers).data
if ($check.status -ne 'active' -or $check.health -eq 'degraded') {
  throw "CLI probe failed. Account status: $($check.status). $($check.error)"
}

$before = (Invoke-RestMethod -Uri $accountUrl -Headers $headers).data
if ($before.provider -ne $provider -or !$before.isActive -or $before.status -ne 'active') {
  throw 'The account is ineligible for chat.'
}
```

`POST …/check` calls the runner directly for that account ID. `health: "degraded"` means the probe failed even if `status` remains `active`. The sign-in probe and `/check` run the CLI through the adapter. Requests that use the router, such as chat, update `lastUsedAt`.

```ts
await adapter.runOnce(
  { messages: [{ role: "user", content: "Reply with exactly: PING_OK" }] },
  { configDir: account.configDir },
);
```

### Send a chat request and verify account usage

```powershell
$chatBody = @{
  messages = @(@{ role = 'user'; content = 'Reply with OK.' })
} | ConvertTo-Json -Depth 5
$chat = (Invoke-RestMethod -Method Post -Uri "$base/api/v1/chat/completions" -Headers $headers -ContentType $json -Body $chatBody).data
$reply = $chat.choices[0].message.content
if ([string]::IsNullOrWhiteSpace($reply)) { throw 'Chat returned no answer.' }

for ($attempt = 0; $attempt -lt 10; $attempt++) {
  $after = (Invoke-RestMethod -Uri $accountUrl -Headers $headers).data
  if ($after.lastUsedAt -and $after.lastUsedAt -ne $before.lastUsedAt) { break }
  Start-Sleep -Milliseconds 500
}
if (!$after.lastUsedAt -or $after.lastUsedAt -eq $before.lastUsedAt) {
  throw 'The response arrived before account usage was recorded.'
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

A chat response and a new `lastUsedAt` on the same account ID show that the gateway used the newly authenticated account. `bumpUsage()` runs asynchronously, so the example polls the account briefly after the response. `windowRequests` increases in the active window or resets to 1 when a new window starts.

## 6. Use the account for file jobs

`POST /api/v1/files/jobs` accepts a multipart upload. The service chooses a processor based on file type and `FILE_PROCESSOR_PROVIDER`, then records the job as `queued`. The controller signals the worker and returns HTTP `202`.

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

The worker takes the job from the queue and sets it to `processing`. The Claude and Codex processors use the same `routeCliAccount()` as chat. This excerpt shows the Codex processor callback using the selected account directory.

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

The worker validates the result and saves it as an artifact. If the output matches the input, status becomes `unchanged`. The client checks `GET /api/v1/files/jobs/:id` and retrieves the artifact from `GET /api/v1/files/jobs/:id/output` when status is `processed` or `unchanged`.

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
