-- Leave all existing conversations ineligible, regardless of their title or title source.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS local_title_candidate jsonb;
