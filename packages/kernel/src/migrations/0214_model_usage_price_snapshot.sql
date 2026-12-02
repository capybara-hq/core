-- A null snapshot denotes historical usage. Existing rows need no backfill.
ALTER TABLE model_usage ADD COLUMN IF NOT EXISTS price_snapshot jsonb;
