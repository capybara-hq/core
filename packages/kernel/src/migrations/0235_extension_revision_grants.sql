-- Revision grants (extension permission model spec 2026-12-04, "Revision grants and enforcement
-- cutover"; plan task 1.2a). An admin approval binds to one exact package revision:
-- (plugin, version, sha512). sha512 is the lowercase hex digest of the package archive, the same
-- form `sha512Hex` gives for npm integrity.
--
-- Expand only. Until the enforcing cutover (plan task 1.5a) the legacy
-- `extension_permission_snapshots` keep governing admission (shadow mode), and nothing here
-- refuses a start, load or call. Inherited databases get the new columns empty: an install has no
-- approved or candidate revision until a grant-aware path writes one.
--
-- Creating the triggers and the foreign key takes short locks on extension_installs, accounts and
-- orgs. The lock wait is bounded so a busy table fails the migration instead of queueing writers.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS extension_revision_grants (
  plugin text NOT NULL,
  version text NOT NULL,
  sha512 text NOT NULL CHECK (sha512 ~ '^[0-9a-f]{128}$'),
  -- The canonical permission keys of the reviewed surface, sorted and unique.
  keys jsonb NOT NULL CHECK (jsonb_typeof(keys) = 'array'),
  -- The reviewed bilingual purpose rows, one per key: [{ "key", "zh", "en" }], sorted by key.
  purposes jsonb NOT NULL CHECK (jsonb_typeof(purposes) = 'array'),
  -- sha256 hex of the canonical encoding of `purposes`: continuity compares exact strings.
  purposes_digest text NOT NULL CHECK (purposes_digest ~ '^[0-9a-f]{64}$'),
  -- The full-access realms granted, each with the forcing keys it covers:
  -- { "server": ["host.no-isolation", ...], "browser": [...], "device": [...] }; {} for none.
  realms jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(realms) = 'object'),
  review_hash text NOT NULL CHECK (review_hash <> ''),
  -- The maximum org scope the approver granted; `named` lists its orgs in
  -- extension_revision_grant_orgs.
  org_scope text NOT NULL CHECK (org_scope IN ('all', 'optional', 'named')),
  -- Who granted it: a super admin in review, an operator through config, automatic approval
  -- outside production, or continuity from a previous grant.
  authority text NOT NULL CHECK (authority IN ('super_admin', 'operator_config', 'auto', 'continuity')),
  -- The verified publisher identity (issuer, identity, repository, workflow), or NULL.
  publisher jsonb CHECK (publisher IS NULL OR jsonb_typeof(publisher) = 'object'),
  publisher_evidence text NOT NULL CHECK (publisher_evidence IN ('verified', 'pin_only', 'none')),
  CHECK ((publisher_evidence = 'verified') = (publisher IS NOT NULL)),
  -- The grant this one continued (authority `continuity`).
  continued_version text,
  continued_sha512 text,
  CHECK ((continued_version IS NULL) = (continued_sha512 IS NULL)),
  CHECK ((authority = 'continuity') = (continued_version IS NOT NULL)),
  state text NOT NULL DEFAULT 'approved'
    CHECK (state IN ('approved', 'partially_revoked', 'revoked', 'retired')),
  -- Keys withdrawn by partial revocation; the reviewed rows above never change.
  disabled_keys jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(disabled_keys) = 'array'),
  CHECK (state <> 'approved' OR disabled_keys = '[]'::jsonb),
  CHECK (state <> 'partially_revoked' OR disabled_keys <> '[]'::jsonb),
  approved_by text REFERENCES accounts(id) ON DELETE SET NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  state_changed_by text REFERENCES accounts(id) ON DELETE SET NULL,
  state_changed_at timestamptz,
  PRIMARY KEY (plugin, version, sha512),
  FOREIGN KEY (plugin, continued_version, continued_sha512)
    REFERENCES extension_revision_grants (plugin, version, sha512)
);

CREATE INDEX IF NOT EXISTS extension_revision_grants_live_idx
  ON extension_revision_grants (plugin) WHERE state IN ('approved', 'partially_revoked');

-- The orgs of a `named` org scope. Deleting an org removes its rows.
CREATE TABLE IF NOT EXISTS extension_revision_grant_orgs (
  plugin text NOT NULL,
  version text NOT NULL,
  sha512 text NOT NULL,
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  PRIMARY KEY (plugin, version, sha512, org_id),
  FOREIGN KEY (plugin, version, sha512)
    REFERENCES extension_revision_grants (plugin, version, sha512) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS extension_revision_grant_orgs_org_idx
  ON extension_revision_grant_orgs (org_id);

DROP POLICY IF EXISTS org_scope ON extension_revision_grant_orgs;
CREATE POLICY org_scope ON extension_revision_grant_orgs
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE extension_revision_grant_orgs ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- The approved revision of an install must have a grant; a candidate may exist without one.
ALTER TABLE extension_installs ADD COLUMN IF NOT EXISTS approved_version text;
ALTER TABLE extension_installs ADD COLUMN IF NOT EXISTS approved_sha512 text;
ALTER TABLE extension_installs ADD COLUMN IF NOT EXISTS candidate_version text;
ALTER TABLE extension_installs ADD COLUMN IF NOT EXISTS candidate_sha512 text;
ALTER TABLE extension_installs DROP CONSTRAINT IF EXISTS extension_installs_approved_revision_check;
ALTER TABLE extension_installs ADD CONSTRAINT extension_installs_approved_revision_check
  CHECK ((approved_version IS NULL) = (approved_sha512 IS NULL));
ALTER TABLE extension_installs DROP CONSTRAINT IF EXISTS extension_installs_candidate_revision_check;
ALTER TABLE extension_installs ADD CONSTRAINT extension_installs_candidate_revision_check
  CHECK ((candidate_version IS NULL) = (candidate_sha512 IS NULL)
    AND (candidate_sha512 IS NULL OR candidate_sha512 ~ '^[0-9a-f]{128}$'));
ALTER TABLE extension_installs DROP CONSTRAINT IF EXISTS extension_installs_approved_revision_fkey;
ALTER TABLE extension_installs ADD CONSTRAINT extension_installs_approved_revision_fkey
  FOREIGN KEY (name, approved_version, approved_sha512)
  REFERENCES extension_revision_grants (plugin, version, sha512);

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
