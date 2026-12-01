// r/m are scoped export media and their corresponding cache row.
export const RETRYABLE_MEDIA = `r.published_in_zip IS DISTINCT FROM true AND m.attempts < 3
  AND m.status IN ('failed', 'pending') AND (m.error IN ('network', 'timeout') OR m.error ~ '^http_5[0-9]{2}$')`;

export const MEDIA_RECOVERY_AVAILABLE = `j.status IN ('done', 'failed', 'cancelled') AND j.zip_name IS NOT NULL
  AND j.message_scope_ready AND j.options->>'includeMedia' IS DISTINCT FROM 'false'
  AND j.progress->>'archiveScopeChanged' IS DISTINCT FROM 'true'
  AND (j.progress->>'mediaRetry' = 'true' OR EXISTS (
    SELECT 1 FROM export_job_media r JOIN media m USING (url_key) WHERE r.job_id = j.id
      AND (${RETRYABLE_MEDIA} OR (r.published_in_zip = false AND m.status = 'done'))
  ))`;

export async function recoverInterruptedMedia(client, jobId) {
  await client.query(
    `UPDATE media m SET status = 'failed', error = 'network', updated_at = now()
       FROM export_job_media r WHERE r.job_id = $1 AND r.retry_state = 'claimed' AND m.url_key = r.url_key
         AND m.status IN ('pending', 'failed')`, [jobId]
  );
  await client.query("UPDATE export_job_media SET retry_state = NULL WHERE job_id = $1 AND retry_state = 'claimed'", [jobId]);
}
