ALTER TABLE model_prices ADD COLUMN IF NOT EXISTS cache_write_per_mtok_by_ttl jsonb NOT NULL
  DEFAULT '{}'::jsonb CHECK (jsonb_typeof(cache_write_per_mtok_by_ttl) = 'object');

ALTER TABLE model_usage ADD COLUMN IF NOT EXISTS cache_write_by_ttl jsonb
  CHECK (cache_write_by_ttl IS NULL OR jsonb_typeof(cache_write_by_ttl) = 'array');
