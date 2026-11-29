// Vendored verbatim from discord-servers @ 6fb48947: src/services/ai/lead-filter-verdict.js (see UPSTREAM.md).
import { cleanOneLine, firstCodePoints } from "./lead-filter-message.js";

/**
 * THE lead filter's verdict -> its caught_opportunities columns (contract v2 with the Truck, 2026-11-19). Pure: the
 * catcher (opportunity-service.js) and its tests use it without the AI service.
 */

// Contract v2: the reply's extraction keys -> caught_opportunities columns, cut to these lengths (code points).
export const LEAD_FILTER_COLUMN_LIMITS = Object.freeze({ rate: 80, engine: 40, workSummary: 200 });

const oneLineColumn = (value, max) => {
  if (typeof value !== "string") return null;
  return firstCodePoints(cleanOneLine(value), max).trimEnd() || null;
};

/**
 * A verdict -> its caught_opportunities columns (contract v2): is_rev_share = rev_share, is_nsfw = nsfw, rate (<= 80),
 * engine (<= 40), work_summary (<= 200; one line: CR / LF / TAB -> space, spaces collapsed, trimmed), ai_reasoning =
 * reason. No verdict (a hand-off) = all null.
 */
export function leadFilterCatchColumns(verdict) {
  if (!verdict || typeof verdict !== "object") {
    return { isRevShare: null, isNsfw: null, rate: null, engine: null, workSummary: null, aiReasoning: null };
  }
  return {
    isRevShare: verdict.rev_share === true,
    isNsfw: typeof verdict.nsfw === "boolean" ? verdict.nsfw : null,
    rate: oneLineColumn(verdict.rate, LEAD_FILTER_COLUMN_LIMITS.rate),
    engine: oneLineColumn(verdict.engine, LEAD_FILTER_COLUMN_LIMITS.engine),
    workSummary: oneLineColumn(verdict.work_summary, LEAD_FILTER_COLUMN_LIMITS.workSummary),
    aiReasoning: typeof verdict.reason === "string" ? verdict.reason : null,
  };
}
