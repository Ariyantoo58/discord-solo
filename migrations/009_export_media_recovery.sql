ALTER TABLE export_job_media
  ADD COLUMN published_in_zip boolean,
  ADD COLUMN retry_state text CHECK (retry_state IN ('queued', 'claimed'));

CREATE INDEX export_job_media_retry_idx ON export_job_media (job_id) WHERE retry_state IS NOT NULL;
