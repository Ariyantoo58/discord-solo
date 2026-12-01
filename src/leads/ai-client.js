import { ClaudeError, claudeCompletion } from "../ai/claude-cli.js";
import config from "../config.js";
import { q } from "../db/pool.js";
import log from "../log.js";

const AI_SETTING_KEY = "ai";
const accountIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseClaudeId(value) {
  return typeof value === "string" && accountIdPattern.test(value) ? value.toLowerCase() : null;
}

async function selectedClaudeAccountId() {
  const { rows } = await q("SELECT value->>'claudeAccountId' AS account_id FROM setting WHERE key = $1", [AI_SETTING_KEY]);
  return parseClaudeId(rows[0]?.account_id);
}

async function activeClaudeAccount(id = null) {
  if (!id) return null;
  const { rows } = await q("SELECT id, checked_at::text AS checked_at FROM claude_account WHERE id = $1 AND status = 'active'", [id]);
  return rows[0] ?? null;
}

export class AiError extends Error {
  constructor(message, status = null) {
    super(message);
    this.status = status;
  }
}

export async function describeAi() {
  const accountId = await selectedClaudeAccountId();
  const { rows: accounts } = await q("SELECT id, label, email FROM claude_account WHERE status = 'active' ORDER BY created_at, id");
  return { mode: "claude", claude: { accountId, configured: accounts.some((account) => account.id === accountId), accounts } };
}

export async function saveAiSettings(input) {
  const { mode, claudeAccountId } = input;
  if ((mode !== undefined && mode !== "claude") || Object.keys(input).some((key) => key !== "mode" && key !== "claudeAccountId")) {
    throw Object.assign(new Error("claude_only"), { status: 400, code: "claude_only" });
  }
  const accountId = parseClaudeId(claudeAccountId);
  if (!accountId) throw Object.assign(new Error("claude_account_required"), { status: 400, code: "claude_account_required" });
  if (!(await activeClaudeAccount(accountId))) {
    throw Object.assign(new Error("claude_account_inactive"), { status: 409, code: "claude_account_inactive" });
  }
  await q(
    "INSERT INTO setting (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
    [AI_SETTING_KEY, JSON.stringify({ mode: "claude", claudeAccountId: accountId })]
  );
  return describeAi();
}

export async function aiAvailable() {
  return Boolean(await activeClaudeAccount(await selectedClaudeAccountId()));
}

/** Run one Claude Code completion through the selected signed-in local profile. */
export async function chatCompletion(payload, { signal, timeoutMs = config.ai.timeoutMs } = {}) {
  const account = await activeClaudeAccount(await selectedClaudeAccountId());
  if (!account) throw new AiError("ai_not_configured", 503);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  if (signal?.aborted) onAbort();
  try {
    const completion = await claudeCompletion(account.id, payload, { signal: controller.signal });
    await q("UPDATE claude_account SET last_used_at = now() WHERE id = $1", [account.id])
      .catch(() => log.warn("Claude account usage could not be saved", { accountId: account.id }));
    return completion;
  } catch (error) {
    if (controller.signal.aborted) throw new AiError("timed out", 504);
    if (!(error instanceof ClaudeError)) throw new AiError(error?.message || "transport", null);
    if (error.status === 401) {
      // Keep PostgreSQL's timestamp precision when checking for a newer login check.
      await q("UPDATE claude_account SET status = 'expired' WHERE id = $1 AND checked_at IS NOT DISTINCT FROM $2::timestamptz", [account.id, account.checked_at])
        .catch(() => log.warn("Claude account status could not be updated", { accountId: account.id }));
    }
    throw new AiError(error.code, error.status);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
