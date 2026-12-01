import { STUB_KEY } from "./server.mjs";

/** Test-only transport for the fake model's deterministic verdicts. */
export async function callAiStub(baseUrl, payload, signal) {
  const response = await fetch(`${baseUrl}/api/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": STUB_KEY },
    body: JSON.stringify(payload),
    signal,
  });
  return { status: response.status, response: await response.json() };
}

export async function selectClaudeFixture(page, origin) {
  const request = async (path, method, data) => {
    const result = await page.request.fetch(`${origin}/api${path}`, { method, data, headers: { "x-solo": "1" } });
    if (!result.ok()) throw new Error(`Claude fixture ${path} failed: ${result.status()}`);
    return result.json();
  };
  const account = await request("/claude/accounts", "POST", { label: "Claude simulasi" });
  const checked = await request(`/claude/accounts/${account.id}/check`, "POST");
  if (checked.status !== "active") throw new Error("Claude fixture is signed out");
  await request("/settings/ai", "PUT", { claudeAccountId: account.id });
}
