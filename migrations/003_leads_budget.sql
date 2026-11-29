-- 2026-11-24 (fix-blockers B4): the lead catcher shares the office AI gateway (jala's key and quota), so leads are an
-- explicit per-channel opt-in and every AI call is counted against an hourly and a daily cap.

-- Leads are OFF unless the owner ticks them for a channel; leads_since = when they were turned on (posts older than
-- that, e.g. a gap backfill of old history, are never judged).
ALTER TABLE watch ALTER COLUMN leads SET DEFAULT false;
ALTER TABLE watch ADD COLUMN leads_since timestamptz;
-- Before this change the watch picker ticked "leads" by itself for every watched channel, so no existing tick was the
-- owner's choice: every channel starts opted out (the only install had 0 watch rows on 2026-11-24).
UPDATE watch SET leads = false, leads_since = NULL;

-- Gateway errors (5xx / timeout) on one lead: counted apart from its own attempts, so a gateway outage never turns
-- leads into "Gagal"; a lead that keeps failing alone is given up after a few.
ALTER TABLE lead ADD COLUMN gateway_errors integer NOT NULL DEFAULT 0;

-- One row per real call to the AI (failed ones too): the hourly / daily budget is counted from here.
CREATE TABLE ai_call (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  lead_id bigint,
  outcome text,
  duration_ms integer
);
CREATE INDEX ai_call_at_idx ON ai_call (at DESC);
