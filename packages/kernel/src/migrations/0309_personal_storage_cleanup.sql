-- Deployment-only policy, transaction-local mutation evidence and single-use intents.
-- No customer data, object names, vendor IDs or reusable signing material.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS extension_storage_cleanup_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  deployment uuid NOT NULL,
  profile_generation bigint NOT NULL CHECK (profile_generation > 0),
  batch text NOT NULL CHECK (batch <> ''),
  version text NOT NULL CHECK (version <> ''),
  sha512 text NOT NULL CHECK (sha512 ~ '^[0-9a-f]{128}$'),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  tree_digest text NOT NULL CHECK (tree_digest <> ''),
  grant_generation integer NOT NULL CHECK (grant_generation > 0),
  alias text CHECK (alias IS NULL OR alias ~ '^[a-z0-9][a-z0-9-]*$'),
  policy_digest text NOT NULL CHECK (policy_digest ~ '^[0-9a-f]{64}$'),
  key_id text NOT NULL CHECK (key_id <> ''),
  credential_tag text NOT NULL CHECK (credential_tag ~ '^[0-9a-f]{64}$'),
  credential_generation bigint NOT NULL DEFAULT 1 CHECK (credential_generation > 0),
  epoch bigint NOT NULL DEFAULT 1 CHECK (epoch > 0),
  state text NOT NULL CHECK (state IN ('pending','installing','enabled','whole','disabled')),
  cause text NOT NULL CHECK (cause <> ''),
  -- Original epoch of a cleanup-only withdrawal, independent of later config fences.
  withdrawn_epoch bigint CHECK (withdrawn_epoch IS NULL OR
    (state='disabled' AND cause IN ('withdrawal','credential') AND withdrawn_epoch > 0 AND withdrawn_epoch < epoch)),
  unknown_through bigint NOT NULL DEFAULT 0 CHECK (unknown_through >= 0)
);

CREATE TABLE IF NOT EXISTS extension_storage_cleanup_attempts (
  operation uuid PRIMARY KEY,
  incarnation uuid NOT NULL,
  epoch bigint NOT NULL CHECK (epoch > 0),
  spent boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS storage_cleanup_expiry ON extension_storage_cleanup_attempts (expires_at);

CREATE TABLE IF NOT EXISTS extension_storage_cleanup_changes (
  xid bigint NOT NULL DEFAULT txid_current(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  kind text NOT NULL CHECK (kind IN ('invalidate','credential','whole','install','advance')),
  version text,
  sha512 text,
  generation integer,
  PRIMARY KEY (xid,seq)
);

CREATE OR REPLACE FUNCTION guard_storage_cleanup_policy() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  IF TG_OP <> 'UPDATE' OR NEW.epoch < OLD.epoch OR NEW.credential_generation < OLD.credential_generation
     OR NEW.unknown_through < OLD.unknown_through THEN
    RAISE EXCEPTION 'Cannot reset storage cleanup fence';
  END IF;
  IF NEW.epoch = OLD.epoch AND
     (to_jsonb(OLD) - 'unknown_through') <> (to_jsonb(NEW) - 'unknown_through') AND
     NOT (OLD.state = 'enabled' AND NEW.state = 'whole' AND NEW.cause = 'whole'
          AND (to_jsonb(OLD) - ARRAY['state','cause']) = (to_jsonb(NEW) - ARRAY['state','cause'])) THEN
    RAISE EXCEPTION 'Storage cleanup policy change needs a new epoch';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS protect_storage_policy ON extension_storage_cleanup_policy;
CREATE TRIGGER protect_storage_policy BEFORE UPDATE OR DELETE ON extension_storage_cleanup_policy
  FOR EACH ROW EXECUTE FUNCTION guard_storage_cleanup_policy();
DROP TRIGGER IF EXISTS protect_storage_policy_reset ON extension_storage_cleanup_policy;
CREATE TRIGGER protect_storage_policy_reset BEFORE TRUNCATE ON extension_storage_cleanup_policy
  FOR EACH STATEMENT EXECUTE FUNCTION guard_storage_cleanup_policy();

-- Record each edge, including a return to an old value. Never take a policy lock
-- in a row trigger. Keep secrets out of both JSON conversion and staged facts.
CREATE OR REPLACE FUNCTION stage_storage_cleanup_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
DECLARE
  kind text := 'invalidate';
  marker text;
  prior jsonb;
  next_row jsonb;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    -- Preserve the existing immediate grant-epoch bump on TRUNCATE. The whole
    -- cleanup binding is invalid even when the table contained no matching row.
    -- A cascading statement visits multiple tables, possibly with constraints
    -- already immediate. A single credential fence covers them all. The transaction
    -- marker also distinguishes a bulk reset from ordinary config writes at settlement.
    IF current_setting('capybara.storage_truncated',true) IS DISTINCT FROM txid_current()::text THEN
      PERFORM set_config('capybara.storage_truncated',txid_current()::text,true);
      INSERT INTO extension_storage_cleanup_changes(kind) VALUES ('credential');
    END IF;
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'secrets' THEN
    IF NOT (coalesce(OLD.org_id = '_deployment' AND OLD.namespace = 'kernel' AND
            starts_with(OLD.key,'plugin-deployment-config:object-store-s3:'),false)
       OR coalesce(NEW.org_id = '_deployment' AND NEW.namespace = 'kernel' AND
            starts_with(NEW.key,'plugin-deployment-config:object-store-s3:'),false)) THEN RETURN NULL; END IF;
    kind := 'credential';
  ELSIF TG_TABLE_NAME = 'extension_profile' THEN
    IF TG_OP = 'UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NULL; END IF;
  ELSIF TG_TABLE_NAME = 'extension_installs' THEN
    IF OLD.name IS DISTINCT FROM 'object-store-s3' AND NEW.name IS DISTINCT FROM 'object-store-s3' THEN RETURN NULL; END IF;
    prior := to_jsonb(OLD) - ARRAY['updated_at','updated_by','installed_at','installed_by'];
    next_row := to_jsonb(NEW) - ARRAY['updated_at','updated_by','installed_at','installed_by'];
    -- Observe every generation edge from 0266, even if a later write restores
    -- the same metadata. Forward steps only preserve a pending first install.
    IF TG_OP = 'UPDATE' AND prior = next_row THEN RETURN NULL; END IF;
    IF TG_OP = 'INSERT' AND NEW.source = 'bootstrap' AND NEW.candidate_version IS NULL
       AND (NEW.migrated_sha IS NULL OR NEW.migrated_sha=NEW.sha256)
       AND (NEW.enabled_at IS NULL OR NEW.desired_state='enabled') THEN
      kind := 'install';
    ELSIF TG_OP = 'UPDATE' AND
      prior - ARRAY['required','desired_state','approved_version','approved_sha512','approved_generation','install_generation','migrated_sha','enabled_at'] =
      next_row - ARRAY['required','desired_state','approved_version','approved_sha512','approved_generation','install_generation','migrated_sha','enabled_at']
      AND NEW.install_generation=OLD.install_generation+1
      AND (NEW.migrated_sha IS NOT DISTINCT FROM OLD.migrated_sha OR
           (OLD.migrated_sha IS NULL AND NEW.migrated_sha=NEW.sha256))
      AND (NEW.enabled_at IS NOT DISTINCT FROM OLD.enabled_at OR
           (OLD.desired_state='disabled' AND NEW.desired_state='enabled'
            AND OLD.enabled_at IS NULL AND NEW.enabled_at IS NOT NULL))
      AND (NOT OLD.required OR NEW.required)
      AND (OLD.desired_state = 'disabled' OR NEW.desired_state = 'enabled')
      AND (OLD.approved_version IS NULL OR (OLD.approved_version,OLD.approved_sha512,OLD.approved_generation) =
           (NEW.approved_version,NEW.approved_sha512,NEW.approved_generation)) THEN
      kind := 'advance';
    END IF;
  ELSE
    IF OLD.plugin IS DISTINCT FROM 'object-store-s3' AND NEW.plugin IS DISTINCT FROM 'object-store-s3' THEN RETURN NULL; END IF;
    IF TG_TABLE_NAME = 'extension_deployment_configs' THEN
      kind := 'credential';
    ELSIF TG_TABLE_NAME = 'extension_revision_grants' AND TG_OP = 'UPDATE' THEN
      prior := to_jsonb(OLD) - ARRAY['approved_by','approved_at','state_changed_at','state_changed_by'];
      next_row := to_jsonb(NEW) - ARRAY['approved_by','approved_at','state_changed_at','state_changed_by'];
      IF prior = next_row THEN RETURN NULL; END IF;
      marker := current_setting('capybara.storage_whole_revoke',true);
      IF marker = concat_ws(':',txid_current(),OLD.sha512,OLD.generation,OLD.version)
         AND OLD.state = 'approved' AND NEW.state = 'revoked' AND NOT NEW.revoked_by_keys
         AND OLD.disabled_keys = '[]'::jsonb AND prior - 'state' = next_row - 'state' THEN
        PERFORM set_config('capybara.storage_whole_revoke','',true);
        INSERT INTO extension_storage_cleanup_changes(kind,version,sha512,generation)
        VALUES ('whole',OLD.version,OLD.sha512,OLD.generation);
        RETURN NULL;
      END IF;
    END IF;
  END IF;
  INSERT INTO extension_storage_cleanup_changes(kind) VALUES (kind);
  RETURN NULL;
END $$;

-- Same tail for explicit settlement and the deferred path, regardless of the
-- order of grant_epoch events queued by 0234 and 0235 on other tables.
CREATE OR REPLACE FUNCTION settle_storage_cleanup() RETURNS void
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
DECLARE
  p extension_storage_cleanup_policy%ROWTYPE;
  i extension_installs%ROWTYPE;
  kinds text[];
  transition text := 'disabled';
  reason text := 'authority';
BEGIN
  IF current_setting('capybara.storage_settled',true) = txid_current()::text THEN
    IF EXISTS (SELECT 1 FROM extension_storage_cleanup_changes WHERE xid = txid_current()) THEN
      RAISE EXCEPTION 'Storage authority changed after settlement';
    END IF;
    RETURN;
  END IF;
  PERFORM 1 FROM extension_grant_epoch WHERE id=1 FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing global grant epoch'; END IF;
  SELECT * INTO p FROM extension_storage_cleanup_policy WHERE singleton FOR UPDATE;
  PERFORM set_config('capybara.storage_settled',txid_current()::text,true);
  SELECT array_agg(kind ORDER BY seq) INTO kinds FROM extension_storage_cleanup_changes WHERE xid=txid_current();
  IF kinds IS NULL THEN RETURN; END IF;
  IF p.singleton THEN
    IF kinds = ARRAY['whole'] AND p.state = 'enabled' AND EXISTS (
      SELECT 1 FROM extension_storage_cleanup_changes WHERE xid=txid_current()
      AND version=p.version AND sha512=p.sha512 AND generation=p.grant_generation
    ) THEN
      transition := 'whole';
      reason := 'whole';
    ELSIF (p.state='pending' AND kinds[1]='install' AND array_remove(kinds,'advance')=ARRAY['install'])
       OR (p.state='installing' AND array_remove(kinds,'advance')=ARRAY[]::text[]) THEN
      -- First installation can span disabled insertion, promotion, required marking
      -- and enable before the host records even an empty migration. Only forward
      -- transitions on the exact reviewed pin qualify.
      SELECT * INTO i FROM extension_installs WHERE name='object-store-s3';
      IF i.sha256=p.sha256 AND i.version=p.version AND i.source='bootstrap'
         AND (i.migrated_sha IS NULL OR i.migrated_sha=p.sha256)
         AND i.candidate_version IS NULL AND (i.approved_version IS NULL OR
          (i.approved_version=p.version AND i.approved_sha512=p.sha512 AND i.approved_generation=p.grant_generation))
         AND EXISTS (SELECT 1 FROM extension_packages WHERE name=i.name AND version=p.version
                     AND sha256=i.sha256 AND sha512=p.sha512 AND blob_store='pg')
         AND EXISTS (SELECT 1 FROM extension_revision_grants WHERE plugin=i.name AND version=p.version
                     AND sha512=p.sha512 AND generation=p.grant_generation AND state='approved'
                     AND personal_storage=p.tree_digest) THEN
        transition := CASE WHEN i.required AND i.desired_state='enabled' AND i.approved_version IS NOT NULL
                           AND i.migrated_sha=p.sha256 THEN 'enabled' ELSE 'installing' END;
        reason := 'first_install';
      END IF;
    ELSIF 'credential' = ANY(kinds) THEN
      reason := 'credential';
    END IF;
    -- Only isolated credential changes preserve an existing withdrawal. Mixed
    -- transactions invalidate it even when the final reason is credential.
    UPDATE extension_storage_cleanup_policy SET state=transition, cause=reason,
      withdrawn_epoch=CASE WHEN current_setting('capybara.storage_truncated',true) IS DISTINCT FROM txid_current()::text
                            AND array_remove(kinds,'credential')=ARRAY[]::text[]
                           THEN p.withdrawn_epoch ELSE NULL END,
      epoch=epoch+CASE WHEN transition='whole' THEN 0 ELSE 1 END,
      credential_generation=credential_generation+CASE WHEN 'credential'=ANY(kinds) THEN 1 ELSE 0 END
    WHERE singleton;
  END IF;
  DELETE FROM extension_storage_cleanup_changes WHERE xid=txid_current();
END $$;

CREATE OR REPLACE FUNCTION finish_storage_cleanup_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  PERFORM settle_storage_cleanup();
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS finish_storage_change ON extension_storage_cleanup_changes;
CREATE CONSTRAINT TRIGGER finish_storage_change AFTER INSERT ON extension_storage_cleanup_changes
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finish_storage_cleanup_change();

CREATE OR REPLACE FUNCTION notify_storage_cleanup_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = capybara, pg_temp AS $$
BEGIN
  PERFORM pg_notify('capybara_storage_cleanup',NEW.epoch::text);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS notify_storage_change ON extension_storage_cleanup_policy;
CREATE TRIGGER notify_storage_change AFTER INSERT OR UPDATE OF epoch,state ON extension_storage_cleanup_policy
  FOR EACH ROW EXECUTE FUNCTION notify_storage_cleanup_change();

DROP TRIGGER IF EXISTS storage_change ON extension_installs;
CREATE TRIGGER storage_change AFTER INSERT OR UPDATE OR DELETE ON extension_installs
  FOR EACH ROW EXECUTE FUNCTION stage_storage_cleanup_change();
DROP TRIGGER IF EXISTS storage_reset ON extension_installs;
CREATE TRIGGER storage_reset BEFORE TRUNCATE ON extension_installs
  FOR EACH STATEMENT EXECUTE FUNCTION stage_storage_cleanup_change();

DROP TRIGGER IF EXISTS storage_change ON extension_revision_grants;
CREATE TRIGGER storage_change AFTER INSERT OR UPDATE OR DELETE ON extension_revision_grants
  FOR EACH ROW EXECUTE FUNCTION stage_storage_cleanup_change();
DROP TRIGGER IF EXISTS storage_reset ON extension_revision_grants;
CREATE TRIGGER storage_reset BEFORE TRUNCATE ON extension_revision_grants
  FOR EACH STATEMENT EXECUTE FUNCTION stage_storage_cleanup_change();

DROP TRIGGER IF EXISTS storage_change ON extension_revision_grant_orgs;
CREATE TRIGGER storage_change AFTER INSERT OR UPDATE OR DELETE ON extension_revision_grant_orgs
  FOR EACH ROW EXECUTE FUNCTION stage_storage_cleanup_change();
DROP TRIGGER IF EXISTS storage_reset ON extension_revision_grant_orgs;
CREATE TRIGGER storage_reset BEFORE TRUNCATE ON extension_revision_grant_orgs
  FOR EACH STATEMENT EXECUTE FUNCTION stage_storage_cleanup_change();

DROP TRIGGER IF EXISTS storage_change ON extension_profile;
CREATE TRIGGER storage_change AFTER INSERT OR UPDATE OR DELETE ON extension_profile
  FOR EACH ROW EXECUTE FUNCTION stage_storage_cleanup_change();
DROP TRIGGER IF EXISTS storage_reset ON extension_profile;
CREATE TRIGGER storage_reset BEFORE TRUNCATE ON extension_profile
  FOR EACH STATEMENT EXECUTE FUNCTION stage_storage_cleanup_change();

DROP TRIGGER IF EXISTS storage_change ON extension_deployment_configs;
CREATE TRIGGER storage_change AFTER INSERT OR UPDATE OR DELETE ON extension_deployment_configs
  FOR EACH ROW EXECUTE FUNCTION stage_storage_cleanup_change();
DROP TRIGGER IF EXISTS storage_reset ON extension_deployment_configs;
CREATE TRIGGER storage_reset BEFORE TRUNCATE ON extension_deployment_configs
  FOR EACH STATEMENT EXECUTE FUNCTION stage_storage_cleanup_change();

DROP TRIGGER IF EXISTS storage_change ON secrets;
CREATE TRIGGER storage_change AFTER INSERT OR UPDATE OR DELETE ON secrets
  FOR EACH ROW EXECUTE FUNCTION stage_storage_cleanup_change();
DROP TRIGGER IF EXISTS storage_reset ON secrets;
CREATE TRIGGER storage_reset BEFORE TRUNCATE ON secrets
  FOR EACH STATEMENT EXECUTE FUNCTION stage_storage_cleanup_change();
