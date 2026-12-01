import { randomUUID } from "node:crypto";
import { ClaudeError } from "../../src/ai/claude-cli.js";
import { q } from "../../src/db/pool.js";
import { saveAiSettings } from "../../src/leads/ai-client.js";
import { callAiStub } from "../ai-stub/client.mjs";

export async function seedClaudeFixture() {
  const id = randomUUID();
  await q("INSERT INTO claude_account (id, label, status) VALUES ($1, 'Claude simulasi', 'active')", [id]);
  await saveAiSettings({ claudeAccountId: id });
  return id;
}

export async function stubClaudeCompletion(_id, payload, { signal }) {
  const { status, response } = await callAiStub("http://127.0.0.1:18651", payload, signal);
  if (!response.success) throw new ClaudeError(status, status === 401 ? "claude_login_required" : "claude_request_failed");
  return response.data;
}
