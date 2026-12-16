-- Offline contract. Fence old writers and drain wider work before running this file.
-- Keep admission closed until the platform writer publishes the staged baseline and
-- its revocations, profile transitions and reconciliation jobs in one transaction.
SET LOCAL lock_timeout = '5s';
SET LOCAL capybara.scope = 'platform';

CREATE TABLE IF NOT EXISTS permission_config_stage (
  id text PRIMARY KEY CHECK (id = 'platform'),
  previous_hash text NOT NULL CHECK (previous_hash COLLATE "C" ~ '^[0-9a-f]{64}$'),
  baseline jsonb NOT NULL CHECK (jsonb_typeof(baseline) = 'object'),
  baseline_hash text NOT NULL CHECK (baseline_hash COLLATE "C" ~ '^[0-9a-f]{64}$')
);

-- Also serialize the absence of either singleton.
LOCK TABLE permission_config_publication, permission_config_stage IN SHARE ROW EXCLUSIVE MODE;

-- Validate before sorting and deduplicating, including the raw entry count.
CREATE OR REPLACE FUNCTION pg_temp.permission_host_bytes(hosts jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  items text;
BEGIN
  IF jsonb_typeof(hosts) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Expected a public host list';
  END IF;
  IF jsonb_array_length(hosts) > 4096 OR EXISTS (
    SELECT FROM jsonb_array_elements(hosts) AS entry(item)
    CROSS JOIN LATERAL (SELECT (item #>> '{}') COLLATE "C" AS host) AS names
    WHERE jsonb_typeof(item) <> 'string' OR length(host) > 253
      OR host !~ '^([*][.])?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'
      OR host ~ '[.](local|internal|localhost)$'
  ) THEN
    RAISE EXCEPTION 'Invalid public host list';
  END IF;
  SELECT string_agg(to_json(host)::text, ',' ORDER BY host) INTO items
  FROM (SELECT DISTINCT value COLLATE "C" AS host FROM jsonb_array_elements_text(hosts)) AS sorted;
  RETURN '[' || coalesce(items, '') || ']';
END
$$;

CREATE OR REPLACE FUNCTION pg_temp.permission_source_bytes(src jsonb, field text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  encoded text;
BEGIN
  IF src = '{"kind":"deployment-setting"}'::jsonb THEN
    RETURN '{"kind":"deployment-setting"}';
  END IF;
  IF jsonb_typeof(src) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid permission source for %', field;
  END IF;
  IF src - 'value' <> '{"kind":"configured"}'::jsonb OR NOT (src ? 'value') THEN
    RAISE EXCEPTION 'Invalid permission source tag for %', field;
  END IF;
  IF field = 'hosts' THEN
    encoded := pg_temp.permission_host_bytes(src -> 'value');
  ELSIF (field = 'outsideSandbox' AND src ->> 'value' IN ('allowed','off'))
     OR (field = 'mode' AND src ->> 'value' IN ('open','allowlist')) THEN
    encoded := to_json(src ->> 'value')::text;
  ELSE
    RAISE EXCEPTION 'Invalid configured value for %', field;
  END IF;
  RETURN '{"kind":"configured","value":' || encoded || '}';
END
$$;

-- AllowedProfilesSchema orders only selected entries. Counting matches against
-- the fixed enum rejects duplicates and unknown values, including non-strings.
CREATE OR REPLACE FUNCTION pg_temp.permission_profile_bytes(profiles jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  selected text;
  matches integer;
BEGIN
  IF profiles IS NULL THEN RETURN ''; END IF;
  IF jsonb_typeof(profiles) <> 'array' OR NOT (profiles ? 'request-approval') THEN
    RAISE EXCEPTION 'Invalid permission profiles';
  END IF;
  SELECT count(*), string_agg(to_json(profile)::text, ',' ORDER BY position)
    INTO matches, selected
  FROM unnest(ARRAY['request-approval','approve-for-me','full-access'])
    WITH ORDINALITY AS choices(profile, position)
  WHERE profiles ? profile;
  IF matches <> jsonb_array_length(profiles) THEN
    RAISE EXCEPTION 'Invalid or duplicate permission profiles';
  END IF;
  RETURN ',"allowedProfiles":[' || selected || ']';
END
$$;

-- JSONB does not retain the writer's key order or compact separators. Validate
-- every key and reconstruct the UTF-8 input to the TypeScript fingerprint.
CREATE OR REPLACE FUNCTION pg_temp.permission_projection_bytes(p jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  net jsonb := p -> 'network';
  profiles text := pg_temp.permission_profile_bytes(p -> 'allowedProfiles');
  compact text;
BEGIN
  IF jsonb_typeof(net) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Missing permission network';
  END IF;
  IF p -> 'version' = '3'::jsonb THEN
    IF p - ARRAY['version','outsideSandbox','allowedProfiles','projectReach','network','egress','orgHosts','allowHosts'] <> '{}'
       OR net - ARRAY['default','ceiling'] <> '{}'
       OR (p ->> 'egress' IN ('none','allowlist')) IS NOT TRUE
       OR (p ->> 'orgHosts' IN ('extend','within')) IS NOT TRUE
       OR (p ? 'projectReach' AND (p ->> 'projectReach' IN ('workspace','paths','machine')) IS NOT TRUE)
    THEN
      RAISE EXCEPTION 'Invalid v3 permission projection';
    END IF;
    compact := '{"version":3,"outsideSandbox":'
      || pg_temp.permission_source_bytes(p -> 'outsideSandbox', 'outsideSandbox')
      || profiles
      || CASE WHEN p ? 'projectReach' THEN ',"projectReach":' || to_json(p ->> 'projectReach')::text ELSE '' END
      || ',"network":{"default":' || pg_temp.permission_source_bytes(net -> 'default', 'mode')
      || ',"ceiling":' || pg_temp.permission_source_bytes(net -> 'ceiling', 'mode')
      || '},"egress":' || to_json(p ->> 'egress')::text
      || ',"orgHosts":' || to_json(p ->> 'orgHosts')::text
      || ',"allowHosts":' || pg_temp.permission_host_bytes(p -> 'allowHosts') || '}';
  ELSIF p -> 'version' = '4'::jsonb THEN
    IF p - ARRAY['version','allowedProfiles','network'] <> '{}' OR net - ARRAY['mode','hosts'] <> '{}' THEN
      RAISE EXCEPTION 'Invalid v4 permission projection';
    END IF;
    compact := '{"version":4' || profiles
      || ',"network":{"mode":' || pg_temp.permission_source_bytes(net -> 'mode', 'mode')
      || ',"hosts":' || pg_temp.permission_source_bytes(net -> 'hosts', 'hosts') || '}}';
  ELSE
    RAISE EXCEPTION 'Unsupported permission publication version';
  END IF;
  IF compact IS NULL OR octet_length(convert_to(compact, 'UTF8')) > 65536 THEN
    RAISE EXCEPTION 'Invalid permission projection or projection exceeds 64 KiB';
  END IF;
  RETURN compact;
END
$$;

-- capybara:allow-destructive #1556 validates the frozen inputs before removing retired choices and columns. Replay must branch before reading dropped columns.
DO $$
DECLARE
  active_row permission_config_publication%ROWTYPE;
  pending permission_config_stage%ROWTYPE;
  compact text;
  target jsonb;
  digest text;
BEGIN
  SELECT * INTO active_row FROM permission_config_publication WHERE id = 'platform' FOR UPDATE;
  SELECT * INTO pending FROM permission_config_stage WHERE id = 'platform' FOR UPDATE;

  IF active_row.id IS NOT NULL THEN
    compact := pg_temp.permission_projection_bytes(active_row.projection);
    IF encode(sha256(convert_to(compact, 'UTF8')), 'hex') IS DISTINCT FROM active_row.fingerprint THEN
      RAISE EXCEPTION 'Permission publication fingerprint mismatch';
    END IF;
    IF active_row.projection -> 'version' = '4'::jsonb THEN
      IF pending.id IS NOT NULL THEN
        RAISE EXCEPTION 'Active v4 permission publication still has a pending conversion';
      END IF;
      RETURN;
    END IF;

    target := '{"version":4,"network":{"mode":{"kind":"deployment-setting"},"hosts":{"kind":"deployment-setting"}}}';
    IF active_row.projection ? 'allowedProfiles' THEN
      target := target || jsonb_build_object('allowedProfiles', compact::jsonb -> 'allowedProfiles');
    END IF;
    digest := encode(sha256(convert_to(pg_temp.permission_projection_bytes(target), 'UTF8')), 'hex');
    IF pending.id IS NOT NULL THEN
      IF pending.previous_hash IS DISTINCT FROM active_row.fingerprint
         OR pending.baseline IS DISTINCT FROM target OR pending.baseline_hash IS DISTINCT FROM digest THEN
        RAISE EXCEPTION 'Pending permission conversion differs from the verified publication';
      END IF;
      RETURN;
    END IF;
  END IF;

  LOCK TABLE devices IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE orgs, deployment_settings, device_instances, permission_authority_epochs,
    sandbox_operation_intents, conversations, approvals IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT FROM orgs WHERE jsonb_typeof(settings) IS DISTINCT FROM 'object') THEN
    RAISE EXCEPTION 'Cannot preserve non-object organization settings';
  END IF;

  -- An undecided public "always" approval can still write the retired device list.
  -- Private destinations, Browser ports and site decisions have their own authority.
  IF EXISTS (
    SELECT FROM approvals WHERE kind = 'network' AND status = 'pending'
      AND (scopes IS NULL OR 'always' = ANY(scopes))
      AND detail ->> 'class' IS DISTINCT FROM 'private'
      AND coalesce(detail ->> 'kind', 'command') NOT IN ('loopback','site')
  ) THEN
    RAISE EXCEPTION 'Drain pending public device list approvals before migration';
  END IF;

  IF active_row.id IS NULL THEN
    IF pending.id IS NOT NULL OR EXISTS (SELECT FROM devices)
       OR EXISTS (SELECT FROM device_instances)
       OR EXISTS (SELECT FROM permission_authority_epochs)
       OR EXISTS (SELECT FROM sandbox_operation_intents)
       OR EXISTS (SELECT FROM conversations
                  WHERE permission_consent IS NOT NULL OR permission_profile IS DISTINCT FROM 'approve-for-me')
       OR EXISTS (SELECT FROM deployment_settings
                  WHERE key IN ('devicesNetwork','devicesAllowedProfiles','devicesOutsideSandbox','devicesProjectReach'))
       OR EXISTS (SELECT FROM orgs
                  WHERE settings ?| ARRAY['deviceNetwork','allowedProfiles','outsideSandbox','projectReach'])
    THEN
      RAISE EXCEPTION 'Missing permission publication with existing authority';
    END IF;
  ELSE
    INSERT INTO permission_config_stage(id, previous_hash, baseline, baseline_hash)
      VALUES ('platform', active_row.fingerprint, target, digest);

    WITH restricted AS (
      SELECT DISTINCT org_id FROM devices
      WHERE network_mode IS NOT NULL OR network_hosts IS DISTINCT FROM '[]'::jsonb
    )
    UPDATE orgs AS o SET settings =
      (o.settings - ARRAY['outsideSandbox','projectReach','deviceNetwork'])
      || CASE WHEN o.settings ? 'deviceNetwork' OR o.id IN (SELECT org_id FROM restricted)
              THEN '{"deviceNetwork":{"hosts":[]}}'::jsonb ELSE '{}'::jsonb END
    WHERE o.settings ?| ARRAY['outsideSandbox','projectReach','deviceNetwork']
       OR o.id IN (SELECT org_id FROM restricted);

    INSERT INTO deployment_settings(key, value) VALUES ('devicesNetwork','{"mode":"allowlist","hosts":[]}')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = NULL, updated_at = now();
    DELETE FROM deployment_settings WHERE key IN ('devicesOutsideSandbox','devicesProjectReach');
  END IF;

  ALTER TABLE devices DROP COLUMN IF EXISTS network_mode, DROP COLUMN IF EXISTS network_hosts;
END
$$;
