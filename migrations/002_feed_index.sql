-- The live feed pages realtime / backfill messages newest-first; after a big export the table is mostly export rows,
-- so the feed gets its own partial index (review #20).
CREATE INDEX message_live_idx ON message (id DESC) WHERE source <> 'export';
