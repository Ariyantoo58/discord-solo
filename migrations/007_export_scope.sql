ALTER TABLE export_job ADD COLUMN message_scope_ready boolean NOT NULL DEFAULT false;

ALTER TABLE export_cursor
  ADD COLUMN active_threads_state text NOT NULL DEFAULT 'pending' CHECK (active_threads_state IN ('pending', 'done', 'no_access', 'error')),
  ADD COLUMN archived_threads_state text NOT NULL DEFAULT 'pending' CHECK (archived_threads_state IN ('pending', 'done', 'no_access', 'error')),
  ADD COLUMN active_threads_error text,
  ADD COLUMN archived_threads_error text,
  ADD COLUMN discovered_last_message_id bigint;

UPDATE export_cursor
SET active_threads_state = 'done', archived_threads_state = 'done'
WHERE threads_listed;

UPDATE export_cursor
SET archived_threads_state = 'error', archived_threads_error = error, error = NULL
WHERE NOT threads_listed AND error LIKE 'threads_http_%';

CREATE TABLE export_job_message (
  job_id uuid NOT NULL,
  channel_id bigint NOT NULL,
  message_id bigint NOT NULL,
  PRIMARY KEY (job_id, channel_id, message_id),
  FOREIGN KEY (job_id, channel_id) REFERENCES export_cursor (job_id, channel_id) ON DELETE CASCADE
);

CREATE TABLE export_job_media (
  job_id uuid NOT NULL REFERENCES export_job (id) ON DELETE CASCADE,
  url_key text NOT NULL,
  channel_id bigint,
  message_id bigint,
  PRIMARY KEY (job_id, url_key)
);
