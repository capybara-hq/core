-- The reconcile of extension logins in split mode (docs/superpowers/specs/2026-12-05-extension-login-provisioning-design.md,
-- "Desired state and reconcile"). Both tables are deployment-wide: no org_id, no org policy.

-- The generation the last finished reconcile ran at. A reconcile is outstanding while
-- generation > reconciled_generation; the relay and the 28P01 path owe one only when none is,
-- so their owings are deduplicated by generation.
ALTER TABLE extension_db_logins
  ADD COLUMN IF NOT EXISTS reconciled_generation integer NOT NULL DEFAULT 0
    CHECK (reconciled_generation >= 0);

-- The provisioned handoff table, recorded by the reconcile in its own runtime transaction after
-- the provisioner committed. In split mode the relay claims only from the relation with this OID
-- and owner; NULL (not recorded yet, or single mode) claims nothing in split mode.
ALTER TABLE extension_handoff_tables
  ADD COLUMN IF NOT EXISTS handoff_oid bigint,
  ADD COLUMN IF NOT EXISTS handoff_owner text;
