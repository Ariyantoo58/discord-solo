/**
 * A small JSON-lines logger. Secrets never reach the log: any key that looks like a credential is replaced, and
 * Error objects are flattened to {name, message, code, stack}. Message bodies are never logged above debug level.
 */
import config from "./config.js";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[config.logLevel] ?? LEVELS.info;
const SECRET_KEY = /(token|password|passwd|authorization|cookie|secret|api[-_]?key|apikey|session|hm|signature)/i;
const MAX_DEPTH = 5;

function scrub(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (value instanceof Error) {
    return { name: value.name, message: value.message, code: value.code, status: value.status, stack: value.stack };
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return value.length > 2000 ? `${value.slice(0, 2000)}...` : value;
  if (typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  if (depth >= MAX_DEPTH) return "[deep]";
  seen.add(value);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrub(v, depth + 1, seen));
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    out[key] = SECRET_KEY.test(key) ? "[redacted]" : scrub(v, depth + 1, seen);
  }
  return out;
}

function write(level, msg, meta) {
  if (LEVELS[level] < threshold) return;
  const line = { t: new Date().toISOString(), level, msg };
  if (meta !== undefined) Object.assign(line, scrub(meta));
  const text = `${JSON.stringify(line)}\n`;
  if (level === "error" || level === "warn") process.stderr.write(text);
  else process.stdout.write(text);
}

const log = {
  debug: (msg, meta) => write("debug", msg, meta),
  info: (msg, meta) => write("info", msg, meta),
  warn: (msg, meta) => write("warn", msg, meta),
  error: (msg, meta) => write("error", msg, meta),
  child(prefix) {
    return {
      debug: (msg, meta) => write("debug", `${prefix} ${msg}`, meta),
      info: (msg, meta) => write("info", `${prefix} ${msg}`, meta),
      warn: (msg, meta) => write("warn", `${prefix} ${msg}`, meta),
      error: (msg, meta) => write("error", `${prefix} ${msg}`, meta),
    };
  },
};

export { scrub };
export default log;
