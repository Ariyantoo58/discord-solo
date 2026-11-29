// Adapted from discord-servers @ 6fb48947: src/services/ai/opportunity-ai-service.js — judgePost (:263-382),
// parseLeadFilterReply (:67-93), classifyJudgeError (:49-61), modelMatches (:39-46), leadFilterResponseFormat
// (:18-21), the wrong-model gate (:24-34). Only the transport changed (chatCompletion instead of callOpenAI).
import { deepSanitizeDbStrings, sanitizeDbString } from "../util/db-safe-string.js";
import { chatCompletion } from "./ai-client.js";
import { isDefaultModel } from "./filter-store.js";
import { validateAgainstSchema } from "./lead-filter-schema.js";

export const LEAD_FILTER_REASON_MAX_CHARS = 500;
export const LEAD_FILTER_VERDICTS = Object.freeze(["approved", "rejected"]);
export const DEFAULT_JUDGE_TIMEOUT_MS = 5 * 60 * 1000;
export const MODEL_GATE_MS = 10 * 60 * 1000;

export const leadFilterResponseFormat = (schema) => ({
  type: "json_schema",
  json_schema: { name: "lead_filter", strict: true, schema },
});

const modelGate = { until: 0, answeredBy: null };
/** True while a pinned filter model is paused by the model gate (judgePost would not call the AI at all). */
export function modelGateBlocks(filter, now = Date.now()) {
  return Boolean(filter?.text) && !isDefaultModel(filter.model) && modelGate.until > now;
}

export function resetModelGate() {
  modelGate.until = 0;
  modelGate.answeredBy = null;
}

const normalizeModelId = (value) => (typeof value === "string" ? value.trim().toLowerCase() : "");

export function modelMatches(answered, wanted) {
  const a = normalizeModelId(answered);
  const w = normalizeModelId(wanted);
  if (!a || !w) return false;
  if (a === w || a.startsWith(`${w}@`) || a.startsWith(`${w}[`)) return true;
  return a.startsWith(`${w}-`) && /^\d{8}$/.test(a.slice(w.length + 1));
}

export function classifyJudgeError(err, { timedOut = false } = {}) {
  if (timedOut) return "timeout";
  if (err?.message === "ai_not_configured") return "ai_not_configured";
  const status = Number(err?.status);
  const message = `${err?.message || ""} ${err?.cause?.message || ""}`.toLowerCase();
  if (status === 504 || /timed out|timeout/.test(message)) return "timeout";
  if (status === 429 || /rate ?limit|quota|usage limit|credit balance/.test(message)) return "rate_limited";
  if (status === 401 || status === 403) return "auth";
  if (status === 499) return "cancelled";
  if (status >= 500) return "http_5xx";
  if (status >= 400) return "http_4xx";
  return "transport";
}

export function parseLeadFilterReply(raw, outputSchema) {
  if (typeof raw !== "string" || !raw.trim()) return { ok: false, errorCode: "empty_reply", detail: "no content" };
  let parsed;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return { ok: false, errorCode: "parse_error", detail: "reply is not JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, errorCode: "parse_error", detail: "reply is not a JSON object" };
  }
  const problems = validateAgainstSchema(parsed, outputSchema);
  if (!LEAD_FILTER_VERDICTS.includes(parsed.verdict)) problems.push("$.verdict: not approved / rejected");
  if (problems.length) return { ok: false, errorCode: "schema_violation", detail: problems.slice(0, 5).join("; ") };
  const verdict = deepSanitizeDbStrings({ ...parsed });
  if (typeof verdict.reason === "string") {
    let reason = sanitizeDbString(verdict.reason);
    if (reason.length > LEAD_FILTER_REASON_MAX_CHARS) {
      reason = reason.slice(0, LEAD_FILTER_REASON_MAX_CHARS);
      if (/[\uD800-\uDBFF]$/.test(reason)) reason = reason.slice(0, -1);
    }
    verdict.reason = reason;
  }
  return { ok: true, verdict };
}

/** Judge ONE post with THE lead filter. Never throws: { ok, verdict?, model, latencyMs, errorCode?, detail? }. */
export async function judgePost({ filter, userMessage, timeoutMs = DEFAULT_JUDGE_TIMEOUT_MS, modelPolicy = "strict", now = Date.now }) {
  const startedAt = now();
  const done = (fields) => ({ latencyMs: Math.max(0, now() - startedAt), ...fields });
  if (!filter?.text) return done({ ok: false, errorCode: "filter_missing", detail: "no usable lead filter", model: null });
  const pinned = !isDefaultModel(filter.model);
  if (pinned && modelPolicy === "strict" && modelGate.until > startedAt) {
    return done({
      ok: false,
      errorCode: "model_unavailable",
      detail: `the gateway answered with ${modelGate.answeredBy || "another model"} instead of ${filter.model}; calls paused`,
      model: null,
    });
  }
  const payload = {
    ...(pinned ? { model: filter.model } : {}),
    ...(filter.effort ? { reasoning_effort: filter.effort } : {}),
    ...(Number.isFinite(filter.temperature) ? { temperature: filter.temperature } : {}),
    messages: [
      { role: "system", content: filter.text },
      { role: "user", content: userMessage },
    ],
    response_format: leadFilterResponseFormat(filter.outputSchema),
  };
  let timedOut = false;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  let completion;
  try {
    completion = await chatCompletion(payload, { signal: controller.signal, timeoutMs });
  } catch (err) {
    return done({
      ok: false,
      errorCode: classifyJudgeError(err, { timedOut }),
      errorStatus: Number.isFinite(Number(err?.status)) ? Number(err.status) : null,
      detail: `${err?.message || "AI call failed"}`.slice(0, 300),
      model: null,
    });
  } finally {
    clearTimeout(timer);
  }
  const answeredBy = completion?.model || null;
  if (pinned && !modelMatches(answeredBy, filter.model) && modelPolicy === "strict") {
    modelGate.until = now() + MODEL_GATE_MS;
    modelGate.answeredBy = answeredBy;
    return done({ ok: false, errorCode: "model_mismatch", detail: `answered by ${answeredBy || "an unknown model"}, the filter needs ${filter.model}`, model: answeredBy });
  }
  const parsed = parseLeadFilterReply(completion?.choices?.[0]?.message?.content, filter.outputSchema);
  if (!parsed.ok) return done({ ok: false, errorCode: parsed.errorCode, detail: parsed.detail, model: answeredBy });
  return done({ ok: true, verdict: parsed.verdict, model: answeredBy, usage: completion?.usage || null });
}
