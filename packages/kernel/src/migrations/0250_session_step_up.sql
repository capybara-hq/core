ALTER TABLE sessions ADD COLUMN IF NOT EXISTS authenticated_at timestamptz;
UPDATE sessions SET authenticated_at = created_at WHERE authenticated_at IS NULL;
ALTER TABLE sessions ALTER COLUMN authenticated_at SET DEFAULT now();
ALTER TABLE sessions ALTER COLUMN authenticated_at SET NOT NULL;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'browser';
