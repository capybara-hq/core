-- Automatic extension login provisioning (docs/superpowers/specs/2026-12-05-extension-login-provisioning-design.md).
-- All three tables are deployment-wide: they have no org_id and so no org policy.

-- The persisted database mode. Only the one-shot conversion to split roles writes it; every
-- process compares it with db.mode at startup. A database without the marker is in single mode.
-- docker/db-roles.sql creates the same table ahead of the migration so that the runtime login
-- gets SELECT only; keep both definitions identical.
CREATE TABLE IF NOT EXISTS database_mode (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  mode text NOT NULL CHECK (mode IN ('single', 'split')),
  changed_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO database_mode (singleton, mode) VALUES (true, 'single') ON CONFLICT DO NOTHING;

-- The desired state of each extension's dedicated login in split mode. The login name is never
-- stored: it is derived from the database and the extension name. Passwords are sealed with the
-- master keyring (AAD capybara:extension-db-login:<name>:<login>:<revision>).
CREATE TABLE IF NOT EXISTS extension_db_logins (
  name text PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9-]{1,40}$'),
  desired text NOT NULL CHECK (desired IN ('active', 'disabled', 'purged')),
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  password_revision integer NOT NULL DEFAULT 0 CHECK (password_revision >= 0),
  password_master_key_id text,
  password_sealed bytea,
  pending_revision integer,
  pending_master_key_id text,
  pending_password_sealed bytea,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'disabled', 'failed')),
  error_code text,
  provisioned_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((password_sealed IS NULL) = (password_master_key_id IS NULL)),
  CHECK (password_sealed IS NULL OR password_revision > 0),
  CHECK (
    (pending_revision IS NULL AND pending_master_key_id IS NULL AND pending_password_sealed IS NULL)
    OR (pending_revision = password_revision + 1 AND pending_master_key_id IS NOT NULL
      AND pending_password_sealed IS NOT NULL)
  )
);

-- The super admin's confirmed "uninstall and delete data" action, bound to the login row's
-- generation. Without it a purged desired state never drops data. Account erasure clears
-- requested_by; the audit event stays the record of the confirmation.
CREATE TABLE IF NOT EXISTS extension_data_purges (
  name text PRIMARY KEY REFERENCES extension_db_logins (name) ON DELETE CASCADE,
  generation integer NOT NULL CHECK (generation > 0),
  requested_by text,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  audit_id bigint NOT NULL
);
