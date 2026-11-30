-- Preserve stored restrictions before the current permission readers start.
-- Helpers live only in the migrator's PostgreSQL session.
CREATE OR REPLACE FUNCTION pg_temp.permission_hosts_valid(hosts jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN hosts IS NULL THEN true
    WHEN jsonb_typeof(hosts) <> 'array' THEN false
    ELSE jsonb_array_length(hosts) <= 200
      AND (SELECT count(DISTINCT value) = count(*) FROM jsonb_array_elements(hosts))
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(hosts) AS entry(value)
        CROSS JOIN LATERAL (SELECT entry.value #>> '{}' AS host) AS name
        WHERE jsonb_typeof(entry.value) <> 'string' OR length(host) > 253
          OR host !~ '^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'
          OR host ~ '\.(local|internal|localhost)$'
      )
  END
$$;

CREATE OR REPLACE FUNCTION pg_temp.permission_host_overlap(a jsonb, b jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  WITH patterns AS (
    SELECT host, false AS rhs FROM jsonb_array_elements_text(COALESCE(a, '[]')) AS p(host)
    UNION ALL
    SELECT host, true AS rhs FROM jsonb_array_elements_text(COALESCE(b, '[]')) AS p(host)
  ), overlap AS (
    SELECT DISTINCT candidate.host FROM patterns AS candidate
    JOIN patterns AS pattern ON candidate.rhs <> pattern.rhs
    WHERE candidate.host = pattern.host
      OR (left(pattern.host, 2) = '*.'
        AND right(candidate.host, length(pattern.host) - 1) = substring(pattern.host FROM 2))
  )
  SELECT COALESCE(jsonb_agg(host ORDER BY host), '[]') FROM overlap
$$;

CREATE OR REPLACE FUNCTION pg_temp.org_permission_network(value jsonb, legacy boolean) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  closed CONSTANT jsonb := '{"default":"allowlist","ceiling":"allowlist","base":"none"}';
BEGIN
  IF value IS NULL THEN RETURN NULL; END IF;
  IF jsonb_typeof(value) <> 'object' THEN RETURN closed; END IF;
  IF legacy AND value ? 'allowHosts' THEN
    IF value - ARRAY['mode', 'allowHosts'] <> '{}'
      OR NOT pg_temp.permission_hosts_valid(value -> 'allowHosts')
      OR (value ? 'mode' AND NOT COALESCE(value ->> 'mode' IN ('open', 'allowlist'), false))
    THEN RETURN closed; END IF;
    RETURN jsonb_strip_nulls(jsonb_build_object(
      'ceiling', CASE WHEN value ->> 'mode' = 'allowlist' THEN 'allowlist' END,
      'base', 'none',
      'extraHosts', NULLIF(value -> 'allowHosts', '[]'::jsonb)));
  END IF;

  IF value - (ARRAY['base', 'extraHosts', 'excludedHosts']
       || CASE WHEN legacy THEN ARRAY['mode'] ELSE ARRAY['default', 'ceiling'] END) <> '{}'
    OR (value ? 'base' AND NOT COALESCE(value ->> 'base' IN ('platform', 'none'), false))
    OR EXISTS (
      SELECT 1 FROM unnest(ARRAY['mode', 'default', 'ceiling']) AS field(key)
      WHERE value ? field.key AND NOT COALESCE(value ->> field.key IN ('open', 'allowlist'), false)
    )
    OR NOT pg_temp.permission_hosts_valid(value -> 'extraHosts')
    OR NOT pg_temp.permission_hosts_valid(value -> 'excludedHosts')
    OR (value ->> 'default' = 'open' AND value ->> 'ceiling' = 'allowlist')
  THEN RETURN closed; END IF;
  IF legacy THEN
    RETURN (value - 'mode') || CASE WHEN value ->> 'mode' = 'allowlist'
      THEN '{"ceiling":"allowlist"}'::jsonb ELSE '{}'::jsonb END;
  END IF;
  RETURN value;
END
$$;

CREATE OR REPLACE FUNCTION pg_temp.narrow_permission_network(current_choice jsonb, old_choice jsonb, legacy_off boolean)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  network jsonb;
  extras jsonb;
  exclusions jsonb;
  ceiling text;
  default_mode text;
BEGIN
  IF current_choice IS NULL OR old_choice IS NULL THEN
    network := COALESCE(current_choice, old_choice, '{}');
  ELSE
    extras := pg_temp.permission_host_overlap(current_choice -> 'extraHosts', old_choice -> 'extraHosts');
    SELECT COALESCE(jsonb_agg(host ORDER BY host), '[]') INTO exclusions
    FROM (
      SELECT host FROM jsonb_array_elements_text(COALESCE(current_choice -> 'excludedHosts', '[]')) AS e(host)
      UNION
      SELECT host FROM jsonb_array_elements_text(COALESCE(old_choice -> 'excludedHosts', '[]')) AS e(host)
    ) AS hosts;
    IF jsonb_array_length(extras) > 200 OR jsonb_array_length(exclusions) > 200 THEN
      RETURN '{"default":"allowlist","ceiling":"allowlist","base":"none"}';
    END IF;
    ceiling := CASE WHEN 'allowlist' IN (current_choice ->> 'ceiling', old_choice ->> 'ceiling')
      THEN 'allowlist' ELSE COALESCE(current_choice ->> 'ceiling', old_choice ->> 'ceiling') END;
    default_mode := CASE WHEN 'allowlist' IN (current_choice ->> 'default', old_choice ->> 'default')
      THEN 'allowlist' ELSE COALESCE(current_choice ->> 'default', old_choice ->> 'default') END;
    network := jsonb_strip_nulls(jsonb_build_object(
      'default', default_mode,
      'ceiling', ceiling,
      'base', CASE WHEN 'none' IN (current_choice ->> 'base', old_choice ->> 'base') THEN 'none'
        ELSE COALESCE(current_choice ->> 'base', old_choice ->> 'base') END,
      'extraHosts', NULLIF(extras, '[]'::jsonb),
      'excludedHosts', NULLIF(exclusions, '[]'::jsonb)));
  END IF;

  IF legacy_off THEN network := network || '{"ceiling":"allowlist"}'; END IF;
  IF network ->> 'ceiling' = 'allowlist' AND network ->> 'default' = 'open' THEN
    network := network || '{"default":"allowlist"}';
  END IF;
  RETURN NULLIF(network, '{}'::jsonb);
END
$$;

-- capybara:allow-destructive replace retired org permission keys with the narrower current choices
WITH legacy_orgs AS (
  SELECT id, settings,
    (settings ? 'autoMode' AND settings ->> 'autoMode' IS DISTINCT FROM 'allowed')
      OR (settings ? 'fullAccess' AND settings ->> 'fullAccess' IS DISTINCT FROM 'allowed') AS legacy_off
  FROM orgs
  WHERE jsonb_typeof(settings) = 'object' AND settings ?| ARRAY['autoMode', 'fullAccess', 'cloudNetwork']
)
UPDATE orgs AS org
SET settings = (old.settings - ARRAY['autoMode', 'fullAccess', 'cloudNetwork', 'outsideSandbox', 'deviceNetwork'])
  || jsonb_strip_nulls(jsonb_build_object(
    'outsideSandbox', CASE
      WHEN old.legacy_off OR (old.settings ? 'outsideSandbox'
        AND old.settings ->> 'outsideSandbox' IS DISTINCT FROM 'allowed') THEN 'off'
      WHEN old.settings ?| ARRAY['autoMode', 'fullAccess', 'outsideSandbox'] THEN 'allowed'
    END,
    'deviceNetwork', pg_temp.narrow_permission_network(
      pg_temp.org_permission_network(old.settings -> 'deviceNetwork', false),
      pg_temp.org_permission_network(old.settings -> 'cloudNetwork', true),
      old.legacy_off)))
FROM legacy_orgs AS old WHERE org.id = old.id;

CREATE OR REPLACE FUNCTION pg_temp.permission_choice(value jsonb, field text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN jsonb_typeof(value) <> 'object' THEN 'off'
    WHEN value - field <> '{}' OR (value ? field AND NOT COALESCE(value ->> field IN ('allowed', 'off'), false))
      THEN 'off'
    ELSE value ->> field
  END
$$;

WITH legacy AS (
  SELECT pg_temp.permission_choice(value, CASE key WHEN 'devicesFullAccess' THEN 'permission' ELSE 'mode' END) AS choice
  FROM deployment_settings WHERE key IN ('devicesAutoMode', 'devicesFullAccess')
)
INSERT INTO deployment_settings (key, value)
SELECT 'devicesOutsideSandbox', jsonb_build_object('permission', CASE WHEN bool_or(choice = 'off') THEN 'off' ELSE 'allowed' END)
FROM legacy HAVING count(choice) > 0
ON CONFLICT (key) DO UPDATE SET value = CASE
  WHEN 'off' IN (pg_temp.permission_choice(deployment_settings.value, 'permission'), EXCLUDED.value ->> 'permission')
    THEN '{"permission":"off"}'::jsonb ELSE EXCLUDED.value END;

INSERT INTO deployment_settings (key, value)
SELECT 'devicesNetwork', '{"ceiling":"allowlist"}'
WHERE EXISTS (
  SELECT 1 FROM deployment_settings
  WHERE key IN ('devicesAutoMode', 'devicesFullAccess')
    AND pg_temp.permission_choice(value, CASE key WHEN 'devicesFullAccess' THEN 'permission' ELSE 'mode' END) = 'off'
)
ON CONFLICT (key) DO UPDATE SET value = CASE
  WHEN jsonb_typeof(deployment_settings.value) <> 'object'
    THEN '{"default":"allowlist","ceiling":"allowlist"}'::jsonb
  WHEN deployment_settings.value - ARRAY['default', 'ceiling'] <> '{}'
    OR EXISTS (
      SELECT 1 FROM jsonb_each_text(deployment_settings.value) AS setting(field, mode)
      WHERE mode IS NULL OR mode NOT IN ('open', 'allowlist')
    ) THEN '{"default":"allowlist","ceiling":"allowlist"}'::jsonb
  ELSE deployment_settings.value || EXCLUDED.value
END;

-- capybara:allow-destructive the current deployment settings now carry both legacy permission switches
DELETE FROM deployment_settings WHERE key IN ('devicesAutoMode', 'devicesFullAccess');

-- capybara:allow-destructive replace each inherited device's retired allowlist snapshot with its current network choice
WITH pinned AS (
  SELECT id, CASE
    WHEN NOT pg_temp.permission_hosts_valid(outer_network -> 'hosts')
      OR NOT pg_temp.permission_hosts_valid(network_hosts) THEN '[]'::jsonb
    WHEN network_hosts = '[]' THEN COALESCE(outer_network -> 'hosts', '[]')
    ELSE pg_temp.permission_host_overlap(outer_network -> 'hosts', network_hosts)
  END AS hosts
  FROM devices WHERE network_mode IS NULL AND outer_network ->> 'kind' = 'allowlist'
)
UPDATE devices AS device
SET network_mode = CASE WHEN pinned.hosts = '[]' THEN 'none' ELSE 'allowlist' END,
  network_hosts = pinned.hosts, outer_network = NULL
FROM pinned WHERE device.id = pinned.id;
