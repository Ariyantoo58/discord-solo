import { chmodSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { callAiStub } from "./client.mjs";

const [source, ...args] = process.argv.slice(2);
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
if (source === "--install") {
  const [file, baseUrl] = args;
  writeFileSync(file, `#!/bin/sh\nexec node ${quote(fileURLToPath(import.meta.url))} ${quote(baseUrl)} "$@"\n`);
  chmodSync(file, 0o700);
} else if (args.includes("auth") && args.includes("status")) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "fixture@example.test" }));
} else {
  const get = (flag) => {
    const index = args.indexOf(flag);
    return index === -1 ? undefined : args[index + 1];
  };
  const schema = JSON.parse(get("--json-schema"));
  const system = await readFile(get("--system-prompt-file"), "utf8");
  let user = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) user += chunk;
  const { status, response } = await callAiStub(source, {
    messages: [{ role: "system", content: system }, { role: "user", content: user }],
    reasoning_effort: get("--effort"),
    model: get("--model"),
    response_format: { type: "json_schema", json_schema: { name: schema.properties?.match ? "custom_filter" : "lead_filter", schema, strict: true } },
  });
  if (!response.success) {
    console.log(JSON.stringify({ is_error: true, errors: [`AI fixture returned HTTP ${status}`] }));
    process.exitCode = 1;
  } else {
    const completion = response.data;
    console.log(JSON.stringify({
      is_error: false,
      structured_output: JSON.parse(completion.choices[0].message.content),
      modelUsage: { [completion.model]: {} },
    }));
  }
}
