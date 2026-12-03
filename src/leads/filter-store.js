// Adapted from discord-servers @ 6fb48947: src/services/ai/lead-filter-service.js (isDefaultModel, canonicalJson,
// computeLeadFilterVersion, normalizeLeadFilter: verbatim logic) + lead-filter-seed.js (readLeadFilterSeed,
// ensureLeadFilterSeeded). Storage: this app's `setting` row "lead_filter" instead of app_settings.
import crypto from "node:crypto";
import fs from "node:fs";
import config from "../config.js";
import { q } from "../db/pool.js";
import log from "../log.js";
import { leadFilterSchemaProblems } from "./lead-filter-schema.js";

export const LEAD_FILTER_KEY = "lead_filter";
export const LEAD_FILTER_CACHE_TTL_MS = 15_000;
const LEGACY_BUNDLED_VERSION = "f1869ae8dfabd20f";
const ENGLISH_BUNDLED_VERSION = "38082fb7b77ae9b9";

export const isDefaultModel = (model) =>
  typeof model !== "string" || !model.trim() || model.trim().toLowerCase() === "default";

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("canonicalJson: non-finite number");
    if (value === undefined || typeof value === "function" || typeof value === "symbol") {
      throw new TypeError(`canonicalJson: unsupported value (${typeof value})`);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

export function computeLeadFilterVersion({ text, output_schema, model, effort, temperature }) {
  const canonical = canonicalJson({ text, output_schema, model, effort, temperature });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
}

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function normalizeLeadFilter(setting) {
  if (!setting) return { ok: false, error: "filter_missing", detail: "no lead_filter row" };
  const value = setting.value;
  if (!isPlainObject(value)) return { ok: false, error: "filter_invalid", detail: "value is not an object" };
  const problems = [];
  if (typeof value.text !== "string" || !value.text.trim()) problems.push("text");
  if (!isPlainObject(value.output_schema)) problems.push("output_schema");
  if (value.model !== undefined && value.model !== null && typeof value.model !== "string") problems.push("model");
  if (value.effort !== undefined && value.effort !== null && typeof value.effort !== "string") problems.push("effort");
  if (value.temperature !== undefined && value.temperature !== null && !Number.isFinite(value.temperature)) {
    problems.push("temperature");
  }
  if (typeof value.version !== "string" || !value.version.trim()) problems.push("version");
  if (problems.length) return { ok: false, error: "filter_invalid", detail: `missing or invalid: ${problems.join(", ")}` };
  const schemaProblems = leadFilterSchemaProblems(value.output_schema);
  if (schemaProblems.length) {
    return { ok: false, error: "filter_invalid", detail: `output_schema: ${schemaProblems.slice(0, 5).join("; ")}` };
  }
  return {
    ok: true,
    filter: {
      text: value.text,
      outputSchema: value.output_schema,
      model: isDefaultModel(value.model) ? "default" : value.model.trim(),
      effort: typeof value.effort === "string" && value.effort.trim() ? value.effort.trim() : null,
      temperature: Number.isFinite(value.temperature) ? value.temperature : null,
      version: value.version.trim(),
      updatedAt: value.updatedAt ?? null,
    },
  };
}

/** A seed (file text or parsed object) -> { ok: true, value, version } | { ok: false, error, detail }. */
export function validateSeed(input) {
  let value = input;
  if (typeof input === "string") {
    try {
      value = JSON.parse(input);
    } catch {
      return { ok: false, error: "seed_not_json", detail: "the file is not JSON" };
    }
  }
  const normalized = normalizeLeadFilter({ value });
  if (!normalized.ok) return { ok: false, error: normalized.error, detail: normalized.detail };
  const computed = computeLeadFilterVersion(value);
  if (computed !== value.version) {
    return { ok: false, error: "seed_version_mismatch", detail: `the file says ${value.version}, its fields hash to ${computed}` };
  }
  return { ok: true, value, version: value.version };
}

let cache = null;

export function invalidateLeadFilterCache() {
  cache = null;
}

export async function getLeadFilter({ now = Date.now() } = {}) {
  if (cache && now - cache.at < LEAD_FILTER_CACHE_TTL_MS) return cache.result;
  let row;
  try {
    ({ rows: [row] } = await q("SELECT value FROM setting WHERE key = $1", [LEAD_FILTER_KEY]));
  } catch (error) {
    return { ok: false, error: "filter_unreadable", detail: error?.message || "read failed" };
  }
  const result = normalizeLeadFilter(row || null);
  cache = { at: now, result };
  return result;
}

/** Seed an empty installation or upgrade the previous bundled default to its English translation. */
export async function ensureLeadFilterSeeded(file = config.ai.leadFilterSeedFile) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    log.error("[lead-filter] seed file unreadable", { file, error: error?.code });
    return { status: "refused", error: "seed_file_unreadable" };
  }
  const seed = validateSeed(text);
  if (!seed.ok) {
    log.error("[lead-filter] seed refused", seed);
    return { status: "refused", ...seed };
  }
  const { rowCount } = await q(
    `INSERT INTO setting (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
     WHERE $3::boolean AND setting.value->>'version' = $4`,
    [LEAD_FILTER_KEY, JSON.stringify(seed.value), seed.version === ENGLISH_BUNDLED_VERSION, LEGACY_BUNDLED_VERSION]
  );
  if (rowCount) invalidateLeadFilterCache();
  return { status: rowCount ? "seeded" : "present", version: seed.version };
}

/** Replace the filter with an uploaded seed (validated; its stored version is carried, never recomputed). */
export async function replaceLeadFilter(input) {
  const seed = validateSeed(input);
  if (!seed.ok) return seed;
  await q(
    `INSERT INTO setting (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [LEAD_FILTER_KEY, JSON.stringify({ ...seed.value, updatedAt: new Date().toISOString() })]
  );
  invalidateLeadFilterCache();
  return { ok: true, version: seed.version };
}
