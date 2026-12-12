-- Expand only. Existing writers also advance the fence, including an A -> B -> A rollback.
-- Deleting an install cascades its attempts, so a reinstall cannot reuse a decision.
SET LOCAL lock_timeout = '5s';

ALTER TABLE extension_installs ADD COLUMN IF NOT EXISTS install_generation bigint NOT NULL DEFAULT 1;

CREATE OR REPLACE FUNCTION advance_extension_install_generation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  -- Match the grant epoch exclusions in 0234, including account erasure via SET NULL.
  ignored constant text[] := ARRAY['installed_at','installed_by','updated_at','updated_by','install_generation'];
BEGIN
  IF (to_jsonb(NEW) - ignored) = (to_jsonb(OLD) - ignored) THEN
    NEW.install_generation := OLD.install_generation;
    RETURN NEW;
  END IF;
  NEW.install_generation := OLD.install_generation + 1;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS install_generation ON extension_installs;
CREATE TRIGGER install_generation BEFORE UPDATE ON extension_installs
  FOR EACH ROW EXECUTE FUNCTION advance_extension_install_generation();

-- A previous binary can reuse a replica id. An incarnation is valid only on a heartbeat
-- that also wrote the protocol, just like the catalog report in 0257.
ALTER TABLE extension_replica_isolation ADD COLUMN IF NOT EXISTS cutover_protocol integer;
ALTER TABLE extension_replica_isolation ADD COLUMN IF NOT EXISTS cutover_incarnation uuid;
ALTER TABLE extension_replica_isolation ADD COLUMN IF NOT EXISTS cutover_reported_at timestamptz;

CREATE TABLE IF NOT EXISTS extension_install_attempts (
  id uuid PRIMARY KEY,
  plugin text NOT NULL REFERENCES extension_installs(name) ON DELETE CASCADE,
  install_generation bigint NOT NULL,
  previous_sha text NOT NULL,
  previous_version text NOT NULL,
  previous_sha512 text NOT NULL,
  previous_generation integer NOT NULL,
  target_sha text NOT NULL,
  target_version text NOT NULL,
  target_sha512 text NOT NULL,
  -- A continuity proposal has only its exact source and review digest until publication.
  target_generation integer,
  review_hash text NOT NULL,
  -- An acknowledged catalog review is warm-only until the catalog transaction publishes.
  reviewer text REFERENCES accounts(id) ON DELETE SET NULL,
  review_intent jsonb,
  CHECK (review_intent IS NULL OR
    (review_hash ~ '^review:v[0-9]+:[0-9a-f]{64}$' AND review_intent @> '{"replaceScope":true}'::jsonb)),
  config_hash text NOT NULL,
  phase text NOT NULL DEFAULT 'warming' CHECK (phase IN ('warming', 'freezing', 'published', 'aborted')),
  expires_at timestamptz NOT NULL,
  migrated_at timestamptz,
  published_generation bigint,
  drain_seconds integer NOT NULL CHECK (drain_seconds BETWEEN 1 AND 600),
  drain_until timestamptz,
  CHECK (drain_until <= expires_at + make_interval(secs => drain_seconds)),
  CHECK (target_generation IS NOT NULL OR
    (phase <> 'published' AND (review_intent IS NOT NULL OR review_hash ~ '^continuity:[0-9a-f]{64}$'))),
  CHECK (previous_sha <> target_sha),
  CHECK (phase NOT IN ('freezing','published') OR migrated_at IS NOT NULL),
  CHECK ((phase = 'published') = (published_generation IS NOT NULL)),
  CHECK ((phase = 'published') = (drain_until IS NOT NULL)),
  FOREIGN KEY (plugin, previous_version, previous_sha512, previous_generation)
    REFERENCES extension_revision_grants(plugin, version, sha512, generation),
  FOREIGN KEY (plugin, target_version, target_sha512, target_generation)
    REFERENCES extension_revision_grants(plugin, version, sha512, generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS extension_install_attempts_active
  ON extension_install_attempts(plugin) WHERE phase IN ('warming', 'freezing');
CREATE INDEX IF NOT EXISTS extension_install_attempts_plugin ON extension_install_attempts(plugin);

-- No org lists or payloads. The digest binds a replica's local ready group snapshot.
CREATE TABLE IF NOT EXISTS extension_install_participants (
  attempt_id uuid NOT NULL REFERENCES extension_install_attempts(id) ON DELETE CASCADE,
  replica_id text NOT NULL,
  incarnation uuid,
  targets_hash text,
  warmed_at timestamptz,
  frozen_at timestamptz,
  PRIMARY KEY (attempt_id, replica_id),
  CHECK (frozen_at IS NULL OR warmed_at IS NOT NULL),
  CHECK (warmed_at IS NULL OR (incarnation IS NOT NULL AND targets_hash IS NOT NULL))
);
