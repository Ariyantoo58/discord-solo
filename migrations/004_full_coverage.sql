-- 0.3.0 (2026-11-27, full coverage): every incoming message is stored, the Direct Messages panel is tracked exactly,
-- DMs and custom AI filters join the watch list, and the catch-up after a disconnect works from recorded gaps.

-- R2: the Direct Messages panel. Discord "closes" a DM (the X in the DM list, on any device) with a CHANNEL_DELETE of
-- the private channel; the channel itself lives on (a new message reopens it). So a private channel is CLOSED, never
-- deleted. Message requests and spam requests are flagged (they are not in the panel).
ALTER TABLE channel ADD COLUMN closed_at timestamptz;
ALTER TABLE channel ADD COLUMN message_request boolean NOT NULL DEFAULT false;
ALTER TABLE channel ADD COLUMN spam boolean NOT NULL DEFAULT false;
ALTER TABLE channel ADD COLUMN listed_at timestamptz;                 -- last READY / READY_SUPPLEMENTAL that listed it
-- R1 catch-up: the newest message id Solo has checked a channel up to (a gap read that found nothing new, e.g. the
-- channel's newest message was deleted, is not read again on every READY).
ALTER TABLE channel ADD COLUMN seen_last_message_id bigint;
UPDATE channel SET closed_at = COALESCE(deleted_at, now()), deleted_at = NULL
 WHERE kind IN ('dm', 'group_dm') AND deleted_at IS NOT NULL;

-- R3: custom AI filters (a name + a plain-words instruction), assigned to watched channels / DMs.
CREATE TABLE ai_filter (
  id bigserial PRIMARY KEY,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  instruction text NOT NULL CHECK (char_length(instruction) BETWEEN 1 AND 2000),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- since = when the filter was assigned to that channel: older posts (a catch-up of old history) are never judged.
CREATE TABLE watch_filter (
  channel_id bigint NOT NULL REFERENCES watch (channel_id) ON DELETE CASCADE,
  filter_id bigint NOT NULL REFERENCES ai_filter (id) ON DELETE CASCADE,
  since timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, filter_id)
);

-- One row per (message, filter): queued -> judged (matched true / false) or failed. The message itself is always
-- stored first (an AI error never loses it).
CREATE TABLE filter_hit (
  id bigserial PRIMARY KEY,
  filter_id bigint NOT NULL REFERENCES ai_filter (id) ON DELETE CASCADE,
  message_id bigint NOT NULL,
  channel_id bigint NOT NULL,
  guild_id bigint,
  author_id bigint,
  author_name text,
  source text NOT NULL,
  posted_at timestamptz,
  url text,
  server_name text,
  channel_name text,
  thread_title text,
  author_is_bot boolean,
  body text NOT NULL,
  content_sha1 text,
  filter_rev text,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'judging', 'judged', 'failed')),
  matched boolean,
  reason text,
  model text,
  reused_from bigint,
  error_code text,
  error_detail text,
  attempts integer NOT NULL DEFAULT 0,
  gateway_errors integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'handled', 'ignored')),
  status_at timestamptz,
  judged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (filter_id, message_id)
);
CREATE INDEX filter_hit_state_idx ON filter_hit (state, next_attempt_at);
CREATE INDEX filter_hit_created_idx ON filter_hit (created_at DESC);
CREATE INDEX filter_hit_sha_idx ON filter_hit (filter_id, content_sha1, judged_at DESC);

-- One AI budget for leads and custom filters (the hourly / daily caps count every row of ai_call).
ALTER TABLE ai_call ADD COLUMN filter_hit_id bigint;

-- R1: catch-up after a disconnect. A gap = messages Discord has in a channel that Solo did not see: (after_id, until_id]
-- (until_id null = up to the newest). Read newest-first like the official client (before=, 50 per page), a few pages
-- per turn and channel so no channel starves the others; a gap stays pending until it is read to its end.
CREATE TABLE catchup_gap (
  id bigserial PRIMARY KEY,
  channel_id bigint NOT NULL,
  guild_id bigint,
  after_id bigint NOT NULL,
  until_id bigint,
  cursor_id bigint,
  priority smallint NOT NULL DEFAULT 3,
  reason text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'no_access', 'error')),
  pages integer NOT NULL DEFAULT 0,
  fetched integer NOT NULL DEFAULT 0,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX catchup_gap_pending_idx ON catchup_gap (priority, updated_at) WHERE state = 'pending';
CREATE UNIQUE INDEX catchup_gap_open_idx ON catchup_gap (channel_id, after_id) WHERE state = 'pending';

-- The Live feed now holds every message: by server, and DMs only.
CREATE INDEX message_guild_live_idx ON message (guild_id, id DESC) WHERE source <> 'export';
CREATE INDEX message_dm_live_idx ON message (id DESC) WHERE guild_id IS NULL AND source <> 'export';
