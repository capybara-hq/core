-- Revision grants (extension permission model spec 2026-12-04, "Revision grants and enforcement
-- cutover"; plan task 1.2a). An admin approval binds to one exact package revision:
-- (plugin, version, sha512). sha512 is the lowercase hex digest of the package archive, the same
-- form `sha512Hex` gives for npm integrity.
--
-- A revision can be reviewed again after its grant was revoked or retired: each review is a new
-- generation, the old rows stay as history, and at most one generation per revision is live
-- (approved or partially revoked).
--
-- Expand only. Until the enforcing cutover (plan task 1.5a) the legacy
-- `extension_permission_snapshots` keep governing admission (shadow mode), and nothing here
-- refuses a start, load or call. Inherited databases get the new columns empty.
--
-- Creating the triggers and the foreign keys takes short locks on extension_installs,
-- extension_packages, accounts and orgs. The lock wait is bounded so a busy table fails the
-- migration instead of queueing writers.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS extension_revision_grants (
  plugin text NOT NULL,
  version text NOT NULL,
  sha512 text NOT NULL CHECK (sha512 ~ '^[0-9a-f]{128}$'),
  generation integer NOT NULL CHECK (generation > 0),
  -- The canonical permission keys of the reviewed surface, sorted and unique. Full access for a
  -- realm is the kernel-generated key `execution.full-access:<realm>`, revocable on its own.
  keys jsonb NOT NULL CHECK (jsonb_typeof(keys) = 'array'),
  -- The reviewed bilingual purpose rows, one per key: [{ "key", "zh", "en" }], sorted by key.
  purposes jsonb NOT NULL CHECK (jsonb_typeof(purposes) = 'array'),
  -- sha256 hex of the canonical encoding of `purposes`: continuity compares exact strings.
  purposes_digest text NOT NULL CHECK (purposes_digest ~ '^[0-9a-f]{64}$'),
  -- The forcing keys each granted full-access realm covers:
  -- { "server": ["host.no-isolation", ...], "browser": [...], "device": [...] }; {} for none.
  realms jsonb NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(realms) = 'object' AND realms - 'server' - 'browser' - 'device' = '{}'::jsonb),
  review_hash text NOT NULL CHECK (review_hash <> ''),
  -- The maximum org scope the approver granted; `named` lists its orgs in
  -- extension_revision_grant_orgs.
  approval_scope text NOT NULL CHECK (approval_scope IN ('all', 'optional', 'named')),
  -- How this grant was made: an admin review, an operator through config or the CLI, automatic
  -- approval outside production, or continuity from a previous grant.
  source text NOT NULL
    CHECK (source IN ('review', 'operator_config', 'operator_cli', 'auto', 'continuity')),
  -- The approving authority exercised; a continuity grant carries its source grant's authority.
  authority text NOT NULL CHECK (authority IN ('super_admin', 'operator', 'auto')),
  CHECK (
    (source = 'review' AND authority = 'super_admin')
    OR (source IN ('operator_config', 'operator_cli') AND authority = 'operator')
    OR (source = 'auto' AND authority = 'auto')
    OR source = 'continuity'
  ),
  -- The verified publisher identity (issuer, identity, repository, workflow), or NULL.
  publisher jsonb CHECK (publisher IS NULL OR jsonb_typeof(publisher) = 'object'),
  publisher_evidence text NOT NULL CHECK (publisher_evidence IN ('verified', 'pin_only', 'none')),
  CHECK ((publisher_evidence = 'verified') = (publisher IS NOT NULL)),
  -- The grant this one continued (source `continuity`).
  continued_version text,
  continued_sha512 text,
  continued_generation integer,
  CHECK (
    (continued_version IS NULL) = (continued_sha512 IS NULL)
    AND (continued_version IS NULL) = (continued_generation IS NULL)
  ),
  CHECK ((source = 'continuity') = (continued_version IS NOT NULL)),
  state text NOT NULL DEFAULT 'approved'
    CHECK (state IN ('approved', 'partially_revoked', 'revoked', 'retired')),
  -- Keys withdrawn by revocation; the reviewed rows above never change.
  disabled_keys jsonb NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(disabled_keys) = 'array' AND keys @> disabled_keys),
  -- Keys no longer needed (a full-access realm whose forcing reasons all went away). Retirement is
  -- not revocation, and a later loss of isolation does not restore a retired key.
  retired_keys jsonb NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(retired_keys) = 'array' AND keys @> retired_keys),
  -- Forcing keys retired per realm ({ "server": ["host.no-isolation"] }), e.g. once the supervisor
  -- became available while another forcing key still applies.
  retired_forcing jsonb NOT NULL DEFAULT '{}'
    CHECK (jsonb_typeof(retired_forcing) = 'object'
      AND retired_forcing - 'server' - 'browser' - 'device' = '{}'::jsonb),
  -- A retired forcing key is one of its realm's own.
  CHECK (coalesce(realms -> 'server', '[]') @> coalesce(retired_forcing -> 'server', '[]')
    AND coalesce(realms -> 'browser', '[]') @> coalesce(retired_forcing -> 'browser', '[]')
    AND coalesce(realms -> 'device', '[]') @> coalesce(retired_forcing -> 'device', '[]')),
  CHECK (state <> 'approved' OR disabled_keys = '[]'::jsonb),
  CHECK (state <> 'partially_revoked' OR disabled_keys <> '[]'::jsonb),
  approved_by text REFERENCES accounts(id) ON DELETE SET NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  state_changed_by text REFERENCES accounts(id) ON DELETE SET NULL,
  state_changed_at timestamptz,
  PRIMARY KEY (plugin, version, sha512, generation),
  FOREIGN KEY (plugin, continued_version, continued_sha512, continued_generation)
    REFERENCES extension_revision_grants (plugin, version, sha512, generation)
);

-- At most one live generation per revision.
CREATE UNIQUE INDEX IF NOT EXISTS extension_revision_grants_live_uq
  ON extension_revision_grants (plugin, version, sha512)
  WHERE state IN ('approved', 'partially_revoked');

-- The orgs of a `named` approval scope. Deleting an org removes its rows.
CREATE TABLE IF NOT EXISTS extension_revision_grant_orgs (
  plugin text NOT NULL,
  version text NOT NULL,
  sha512 text NOT NULL,
  generation integer NOT NULL,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  PRIMARY KEY (plugin, version, sha512, generation, org_id),
  FOREIGN KEY (plugin, version, sha512, generation)
    REFERENCES extension_revision_grants (plugin, version, sha512, generation) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS extension_revision_grant_orgs_org_idx
  ON extension_revision_grant_orgs (org_id);

-- The 0224 form: the uncorrelated settings reads become InitPlans, read once per statement.
DROP POLICY IF EXISTS org_scope ON extension_revision_grant_orgs;
CREATE POLICY org_scope ON extension_revision_grant_orgs
  USING (rls_admits(org_id, (SELECT rls_scope_unrestricted()),
    (SELECT pg_catalog.current_setting('capybara.org_id', true))))
  WITH CHECK (rls_admits(org_id, (SELECT rls_scope_unrestricted()),
    (SELECT pg_catalog.current_setting('capybara.org_id', true))));
ALTER TABLE extension_revision_grant_orgs ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- The approved revision of an install references the grant generation it was promoted under
-- (its state is read at admission); a candidate may exist without any grant.
ALTER TABLE extension_installs ADD COLUMN IF NOT EXISTS approved_version text;
ALTER TABLE extension_installs ADD COLUMN IF NOT EXISTS approved_sha512 text;
ALTER TABLE extension_installs ADD COLUMN IF NOT EXISTS approved_generation integer;
ALTER TABLE extension_installs ADD COLUMN IF NOT EXISTS candidate_version text;
ALTER TABLE extension_installs ADD COLUMN IF NOT EXISTS candidate_sha512 text;
ALTER TABLE extension_installs DROP CONSTRAINT IF EXISTS extension_installs_approved_revision_check;
ALTER TABLE extension_installs ADD CONSTRAINT extension_installs_approved_revision_check
  CHECK ((approved_version IS NULL) = (approved_sha512 IS NULL)
    AND (approved_version IS NULL) = (approved_generation IS NULL));
ALTER TABLE extension_installs DROP CONSTRAINT IF EXISTS extension_installs_candidate_revision_check;
ALTER TABLE extension_installs ADD CONSTRAINT extension_installs_candidate_revision_check
  CHECK ((candidate_version IS NULL) = (candidate_sha512 IS NULL)
    AND (candidate_sha512 IS NULL OR candidate_sha512 ~ '^[0-9a-f]{128}$'));
ALTER TABLE extension_installs DROP CONSTRAINT IF EXISTS extension_installs_approved_revision_fkey;
ALTER TABLE extension_installs ADD CONSTRAINT extension_installs_approved_revision_fkey
  FOREIGN KEY (name, approved_version, approved_sha512, approved_generation)
  REFERENCES extension_revision_grants (plugin, version, sha512, generation);

-- The sha512 of each stored package, so a grant resolves without re-hashing the blob. Filled at
-- ingest and backfilled for older packages by plan task 1.2b; NULL until then.
ALTER TABLE extension_packages ADD COLUMN IF NOT EXISTS sha512 text;
ALTER TABLE extension_packages DROP CONSTRAINT IF EXISTS extension_packages_sha512_check;
ALTER TABLE extension_packages ADD CONSTRAINT extension_packages_sha512_check
  CHECK (sha512 IS NULL OR sha512 ~ '^[0-9a-f]{128}$');

-- Grant state transitions advance the grant epoch (migration 0234) at commit, so replicas drop
-- cached decisions within the 5 s bound once the grant check reads these tables (plan task
-- 1.2b). extension_installs already carries the trigger; its new revision columns are not audit
-- columns, so promotions and candidate changes bump too.
DROP TRIGGER IF EXISTS grant_epoch ON extension_revision_grants;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON extension_revision_grants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION bump_extension_grant_epoch('approved_by', 'approved_at', 'state_changed_by', 'state_changed_at');

DROP TRIGGER IF EXISTS grant_epoch ON extension_revision_grant_orgs;
CREATE CONSTRAINT TRIGGER grant_epoch AFTER INSERT OR UPDATE OR DELETE ON extension_revision_grant_orgs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch();

DROP TRIGGER IF EXISTS grant_epoch_truncate ON extension_revision_grants;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON extension_revision_grants
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
DROP TRIGGER IF EXISTS grant_epoch_truncate ON extension_revision_grant_orgs;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON extension_revision_grant_orgs
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
