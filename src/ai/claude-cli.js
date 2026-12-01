import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import config from "../config.js";

const exec = promisify(execFile);
export const claudeProfilePath = (id) => path.join(config.dataDir, "claude-cli", "accounts", id);
const isolatedOptions = ["--safe-mode", "--setting-sources", ""];
const inherited = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "HOMEDRIVE", "HOMEPATH", "HOME", "TMP", "TEMP", "TMPDIR",
  "USER", "USERNAME", "LANG", "LC_ALL", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR",
]);

function claudeEnv(dir) {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => inherited.has(key.toUpperCase()))),
    CLAUDE_CONFIG_DIR: dir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  };
}

export class ClaudeError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export async function claudeAuthStatus(dir, { signal } = {}) {
  let stdout;
  try {
    ({ stdout } = await exec(config.claude.cliPath, [...isolatedOptions, "auth", "status", "--json"], {
      cwd: dir,
      env: claudeEnv(dir),
      windowsHide: true,
      signal,
      timeout: 12_000,
      maxBuffer: 128 * 1024,
    }));
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error.code === "ENOENT") throw new ClaudeError(503, "claude_cli_missing");
    if (error.killed) throw new ClaudeError(504, "claude_check_timeout");
    // Claude exits with status 1 and emits JSON when its profile is signed out.
    if (error.code !== 1) throw new ClaudeError(502, "claude_check_failed");
    stdout = error.stdout;
  }
  let status;
  try {
    status = JSON.parse(stdout);
  } catch {
    throw new ClaudeError(502, "claude_check_failed");
  }
  if (typeof status?.loggedIn !== "boolean") throw new ClaudeError(502, "claude_check_failed");
  const loggedIn = status.loggedIn && status.authMethod === "claude.ai";
  return { loggedIn, email: loggedIn && typeof status.email === "string" ? status.email : null };
}

function completionError(reply, stderr = "") {
  const detail = [reply?.result, ...(Array.isArray(reply?.errors) ? reply.errors : []), stderr].join(" ");
  if (/not logged in|please run \/login|authentication failed|invalid api key|invalid.*token|\b401\b/i.test(detail)) {
    return new ClaudeError(401, "claude_login_required");
  }
  if (/rate.limit|usage limit|hit your limit|quota exceeded|credit balance|\b429\b/i.test(detail)) {
    return new ClaudeError(429, "claude_usage_limit");
  }
  return new ClaudeError(502, "claude_request_failed");
}

export async function claudeCompletion(id, payload, { signal }) {
  const dir = claudeProfilePath(id);
  const [system, user] = payload.messages || [];
  const schema = payload.response_format?.json_schema?.schema;
  if (payload.messages?.length !== 2 || system.role !== "system" || typeof system.content !== "string" ||
      user.role !== "user" || typeof user.content !== "string" || !schema) {
    throw new ClaudeError(400, "claude_invalid_filter_request");
  }
  const temp = await mkdtemp(path.join(dir, "solo-filter-")).catch((error) => {
    if (error.code === "ENOENT") throw new ClaudeError(401, "claude_login_required");
    throw new ClaudeError(502, "claude_profile_unavailable");
  });
  const promptPath = path.join(temp, "system.txt");
  try {
    if (!(await claudeAuthStatus(dir, { signal })).loggedIn) throw new ClaudeError(401, "claude_login_required");
    await writeFile(promptPath, system.content, { mode: 0o600 });
    const args = [
      "-p", "--output-format", "json", "--no-session-persistence", ...isolatedOptions, "--disable-slash-commands", "--tools", "",
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--max-turns", "3",
      "--system-prompt-file", promptPath, "--json-schema", JSON.stringify(schema),
    ];
    if (["low", "medium", "high", "xhigh", "max"].includes(payload.reasoning_effort)) args.push("--effort", payload.reasoning_effort);
    if (payload.model) args.push("--model", payload.model);
    let reply;
    try {
      const run = exec(config.claude.cliPath, args, {
        cwd: dir, env: claudeEnv(dir), windowsHide: true, signal, maxBuffer: 512 * 1024,
      });
      run.child.stdin.on("error", () => {});
      run.child.stdin.end(user.content, "utf8");
      reply = JSON.parse((await run).stdout);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error.code === "ENOENT") throw new ClaudeError(503, "claude_cli_missing");
      let result;
      try { result = JSON.parse(error.stdout || ""); } catch {}
      throw completionError(result, error.stderr);
    }
    if (!reply || reply.is_error) throw completionError(reply);
    const models = Object.keys(reply.modelUsage ?? {});
    return {
      model: models.length === 1 ? models[0] : null,
      choices: [{ message: { content: reply.structured_output == null ? null : JSON.stringify(reply.structured_output) } }],
      usage: { prompt_tokens: reply.usage?.input_tokens ?? 0, completion_tokens: reply.usage?.output_tokens ?? 0 },
    };
  } finally {
    await unlink(promptPath).catch(() => {});
    await rmdir(temp).catch(() => {});
  }
}

const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
export const claudeLoginCommand = (dir) => `CLAUDE_CONFIG_DIR=${shellQuote(dir)} ${shellQuote(config.claude.cliPath)} auth login --claudeai`;

/** The sign-in terminal handles OAuth interaction. Solo sees only its lifetime. */
export function launchClaudeLogin(dir) {
  const script = readFileSync(new URL("./claude-login.ps1", import.meta.url), "utf8");
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    cwd: dir,
    env: { ...claudeEnv(dir), SOLO_CLAUDE_EXECUTABLE: config.claude.cliPath },
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  // Cancellation signals EOF. No credentials pass through this pipe.
  child.stdin.on("error", () => {});
  const done = new Promise((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ClaudeError(504, "claude_launch_timeout")), 8_000);
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output = (output + chunk).slice(-64);
      if (/^started\r?\n/.test(output)) {
        clearTimeout(timer);
        resolve();
      }
    });
    void done.then(() => {
      clearTimeout(timer);
      reject(new ClaudeError(502, "claude_launch_failed"));
    });
  });
  return {
    ready,
    done,
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 2_000);
      try {
        await done;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
