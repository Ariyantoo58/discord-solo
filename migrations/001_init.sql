-- Discord Solo schema v1. Snowflakes are bigint (text comparison of 17-20 digit ids sorts wrong).
-- Every raw Discord object is kept in jsonb so nothing the API returned is ever lost.

CREATE TABLE owner (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  username text NOT NULL,
  password_hash text NOT NULL,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auth_session (
  id_hash text PRIMARY KEY,                 -- sha256 hex of the cookie token; the token itself is never stored
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,          -- absolute expiry
  ip text,
  user_agent text
);
CREATE INDEX auth_session_expires_idx ON auth_session (expires_at);

-- The ONE Discord account this install belongs to.
CREATE TABLE account (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  discord_user_id bigint,
  username text,
  global_name text,
  avatar text,
  email text,
  first_connected_at timestamptz,
  last_login_at timestamptz,
  last_ready_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO account (id) VALUES (1);

CREATE TABLE guild (
  id bigint PRIMARY KEY,
  name text,
  icon text,
  owner_id bigint,
  member_count integer,
  large boolean,
  joined_at timestamptz,
  present boolean NOT NULL DEFAULT true,     -- false = the account is no longer in it
  lost_at timestamptz,
  lost_reason text,
  roles jsonb,
  member_roles jsonb,                        -- the account's own role ids in this guild
  raw jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE channel (
  id bigint PRIMARY KEY,
  guild_id bigint,
  parent_id bigint,
  kind text NOT NULL CHECK (kind IN ('guild', 'thread', 'dm', 'group_dm')),
  type integer NOT NULL,
  name text,
  topic text,
  position integer,
  nsfw boolean,
  last_message_id bigint,
  owner_id bigint,
  recipient_ids bigint[],
  thread_meta jsonb,                         -- archived, locked, create_timestamp, message_count, applied_tags
  permission_overwrites jsonb,
  raw jsonb,
  deleted_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX channel_guild_idx ON channel (guild_id);
CREATE INDEX channel_parent_idx ON channel (parent_id);

CREATE TABLE discord_user (
  id bigint PRIMARY KEY,
  username text,
  global_name text,
  discriminator text,
  avatar text,
  bot boolean,
  raw jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE relationship (
  user_id bigint PRIMARY KEY,
  type integer NOT NULL,                     -- 1 friend, 2 blocked, 3 incoming, 4 outgoing
  nickname text,
  since timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE message (
  id bigint PRIMARY KEY,
  channel_id bigint NOT NULL,
  guild_id bigint,
  author_id bigint,
  type integer NOT NULL DEFAULT 0,
  content text,
  created_at timestamptz NOT NULL,
  edited_at timestamptz,
  deleted_at timestamptz,
  raw jsonb NOT NULL,
  source text NOT NULL CHECK (source IN ('realtime', 'backfill', 'export')),
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX message_channel_id_idx ON message (channel_id, id);
CREATE INDEX message_received_idx ON message (received_at DESC);

-- Every downloadable file (attachments, embed images, avatars, icons, emoji, stickers), content-addressed on disk.
CREATE TABLE media (
  id bigserial PRIMARY KEY,
  url_key text NOT NULL UNIQUE,              -- scheme://host/path without the signed query
  url text NOT NULL,                         -- the last known full URL (signed)
  kind text NOT NULL,
  message_id bigint,
  channel_id bigint,
  filename text,
  content_type text,
  declared_size bigint,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed', 'too_large', 'blocked')),
  sha256 text,
  ext text,
  stored_bytes bigint,
  error text,
  attempts integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX media_status_idx ON media (status) WHERE status = 'pending';
CREATE INDEX media_message_idx ON media (message_id);

-- Channels the owner watches (live feed + lead catcher). A forum / text channel covers its threads.
CREATE TABLE watch (
  channel_id bigint PRIMARY KEY,
  guild_id bigint,
  leads boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE health_event (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL,
  detail jsonb
);
CREATE INDEX health_event_at_idx ON health_event (at DESC);

CREATE TABLE export_job (
  id uuid PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  phase text,
  options jsonb NOT NULL,
  progress jsonb NOT NULL DEFAULT '{}'::jsonb,
  error text,
  zip_name text,
  zip_bytes bigint,
  zip_sha256 text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE export_cursor (
  job_id uuid NOT NULL REFERENCES export_job (id) ON DELETE CASCADE,
  channel_id bigint NOT NULL,
  ord integer NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'running', 'done', 'no_access', 'error', 'skipped')),
  last_id bigint,                             -- the newest message id fetched so far (forward paging)
  fetched integer NOT NULL DEFAULT 0,
  threads_listed boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0,
  error text,
  PRIMARY KEY (job_id, channel_id)
);

CREATE TABLE lead (
  id bigserial PRIMARY KEY,
  message_id bigint NOT NULL UNIQUE,
  channel_id bigint NOT NULL,
  guild_id bigint,
  author_id bigint,
  source text NOT NULL,                       -- live | thread | gap_backfill | manual
  posted_at timestamptz,
  url text,
  server_name text,
  channel_name text,
  thread_title text,
  author_is_bot boolean,
  body text NOT NULL,
  content_sha1 text,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'judging', 'judged', 'failed')),
  verdict text,
  tier integer,
  reason text,
  rev_share boolean,
  non_dev boolean,
  low_confidence boolean,
  rate text,
  engine text,
  work_summary text,
  nsfw boolean,
  filter_version text,
  model text,
  reused_from bigint,
  error_code text,
  error_detail text,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'ignored')),
  status_at timestamptz,
  judged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX lead_state_idx ON lead (state, next_attempt_at);
CREATE INDEX lead_created_idx ON lead (created_at DESC);
CREATE INDEX lead_sha_idx ON lead (content_sha1, judged_at DESC);

CREATE TABLE setting (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
