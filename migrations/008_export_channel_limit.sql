ALTER TABLE export_cursor ADD COLUMN history_stop text CHECK (history_stop IN ('limit', 'stalled'));

-- An unfinished ZIP may already have a frozen message list from the previous version.
WITH capped AS (
  SELECT e.job_id, e.channel_id, e.message_id,
    row_number() OVER (PARTITION BY e.job_id, e.channel_id ORDER BY e.message_id DESC) AS position
  FROM export_job_message e JOIN export_job j ON j.id = e.job_id JOIN channel c ON c.id = e.channel_id
  WHERE j.status <> 'done' AND j.options->>'scope' IS DISTINCT FROM 'latest' AND c.kind = 'guild' AND c.type IN (0, 5)
)
DELETE FROM export_job_message e USING capped
WHERE e.job_id = capped.job_id AND e.channel_id = capped.channel_id AND e.message_id = capped.message_id AND capped.position > 1000;
