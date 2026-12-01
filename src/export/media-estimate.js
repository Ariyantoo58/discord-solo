import fs from "node:fs";
import config from "../config.js";
import { q } from "../db/pool.js";
import { isAllowedMediaUrl, mediaAbsPath } from "../media/media.js";
import { scanCachedExportMedia } from "./scope.js";

export async function estimateMedia(options, channelIds, unknownHistory) {
  const estimate = { known: 0, likely: 0, cached: 0, pending: 0, skipped: 0, knownDownloadBytes: 0,
    knownArchiveMediaBytes: 0, unknownDownloadSizes: 0, lowerBound: false };
  if (options.includeMedia === false) return estimate;
  const seen = new Set();
  const cachedFiles = new Set();
  await scanCachedExportMedia(options, channelIds, async (query, refs) => {
    const unseen = refs.filter((ref) => !seen.has(ref.url_key));
    if (!unseen.length) return;
    const { rows } = await query(`SELECT url_key, status, attempts, error, declared_size, sha256, ext FROM media
      WHERE url_key = ANY($1::text[])`, [unseen.map((ref) => ref.url_key)]);
    const byUrl = new Map(rows.map((row) => [row.url_key, row]));
    for (const ref of unseen) {
      seen.add(ref.url_key);
      const row = byUrl.get(ref.url_key);
      if (row?.status === "done" && /^[a-f0-9]{64}$/.test(row.sha256 ?? "") && /^[a-z0-9]{1,8}$/.test(row.ext ?? "")) {
        const file = mediaAbsPath(row.sha256, row.ext);
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (stat?.isFile()) {
          estimate.cached += 1;
          if (!cachedFiles.has(file)) estimate.knownArchiveMediaBytes += stat.size;
          cachedFiles.add(file);
          continue;
        }
      }
      const declared = row?.declared_size ?? ref.declared_size;
      if (row?.status === "blocked" || row?.status === "too_large" || !isAllowedMediaUrl(ref.url) ||
          (declared != null && Number(declared) > config.media.maxBytes) ||
          (row?.status === "failed" && (row.attempts >= 3 || !/^(network|timeout|http_5\d{2})$/.test(row.error || "")))) {
        estimate.skipped += 1;
      } else {
        estimate.pending += 1;
        if (declared == null) estimate.unknownDownloadSizes += 1;
        else estimate.knownDownloadBytes += Number(declared);
      }
    }
  });
  estimate.known = seen.size;
  estimate.likely = estimate.known;
  estimate.knownArchiveMediaBytes += estimate.knownDownloadBytes;
  estimate.lowerBound = unknownHistory || estimate.unknownDownloadSizes > 0;
  return estimate;
}

function comparable(actual, expected) {
  return expected === 0 ? actual === 0 : actual >= expected / 4 && actual <= expected * 4;
}

function medianOfThree(values) {
  if (values.length < 3) return undefined;
  return values.slice(0, 3).sort((a, b) => a - b)[1];
}

export async function estimateLocalDurations(options, media, messages) {
  if (media.lowerBound) return {};
  const includeMedia = options.includeMedia !== false;
  const { rows } = await q(`SELECT progress FROM export_job WHERE status = 'done'
    AND zip_name IS NOT NULL AND (options->>'includeMedia' IS DISTINCT FROM 'false') = $1
    AND progress ? 'timings' AND progress->>'timingsReused' IS DISTINCT FROM 'true'
    ORDER BY finished_at DESC LIMIT 30`, [includeMedia]);
  const download = [];
  const build = [];
  for (const { progress: p } of rows) {
    if (p.timings.media?.durationMs > 0 && !p.timings.media.interrupted && p.mediaConcurrency === config.media.concurrency &&
        p.media?.failed === 0 && comparable(p.mediaDownloaded, media.pending) && comparable(p.mediaDownloadBytes, media.knownDownloadBytes)) {
      download.push(p.timings.media.durationMs);
    }
    if (p.timings.build?.durationMs > 0 && !p.timings.build.interrupted &&
        comparable(p.counts?.messages, messages) && comparable(p.archiveMediaBytes, media.knownArchiveMediaBytes)) {
      build.push(p.timings.build.durationMs);
    }
  }
  const mediaMs = includeMedia ? media.pending === 0 ? 0 : medianOfThree(download) : undefined;
  const buildMs = medianOfThree(build);
  return { ...(mediaMs !== undefined ? { mediaMs } : {}), ...(buildMs !== undefined ? { buildMs } : {}) };
}
