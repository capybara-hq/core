-- Copy policy under write-conflicting locks, then fence the old representation before committing.
LOCK TABLE orgs, org_tool_switches, connectors, connector_tools IN SHARE ROW EXCLUSIVE MODE;

-- capybara:allow-destructive The expansion must abort before copying any rules when an old deny list cannot be read.
DO $$
DECLARE
  bad_orgs text;
BEGIN
  SELECT string_agg(id, ', ' ORDER BY id COLLATE "C") INTO bad_orgs
  FROM orgs
  WHERE (settings ? 'automations' AND jsonb_typeof(settings -> 'automations') <> 'object')
    OR (settings -> 'automations' ? 'forbiddenTools'
      AND jsonb_typeof(settings #> '{automations,forbiddenTools}') <> 'array');

  IF bad_orgs IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot migrate unreadable organization tool policy for org IDs: %', bad_orgs;
  END IF;
END
$$;

CREATE SEQUENCE IF NOT EXISTS org_tool_policy_row_revision_seq AS bigint;

CREATE TABLE IF NOT EXISTS org_tool_policies (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  tool_key text COLLATE "C" NOT NULL CHECK (char_length(tool_key) BETWEEN 1 AND 200),
  policy text NOT NULL CHECK (policy IN ('allow', 'ask', 'deny')),
  unattended_policy text NOT NULL CHECK (unattended_policy IN ('allow', 'ask', 'deny')),
  row_revision bigint NOT NULL DEFAULT nextval('org_tool_policy_row_revision_seq'),
  updated_by text REFERENCES accounts(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, tool_key)
);

CREATE TABLE IF NOT EXISTS org_git_push_denials (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  target text COLLATE "C" NOT NULL CHECK (target = '*' OR (
    char_length(target) <= 191 AND target ~ '^[a-z0-9_.-]+/[a-z0-9_.-]+$'
    AND split_part(target, '/', 1) NOT IN ('.', '..')
    AND split_part(target, '/', 2) NOT IN ('.', '..')
  )),
  updated_by text REFERENCES accounts(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, target)
);

DROP POLICY IF EXISTS org_scope ON org_tool_policies;
CREATE POLICY org_scope ON org_tool_policies USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
DROP POLICY IF EXISTS org_scope ON org_git_push_denials;
CREATE POLICY org_scope ON org_git_push_denials USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

ALTER TABLE connector_tools ADD COLUMN IF NOT EXISTS declaration_policy text
  CHECK (declaration_policy IN ('allow', 'ask', 'deny'));

-- Keep the old admin columns for old readers. The separately stored baseline comes from the
-- retained template or annotations. An admin allow cannot erase a template or annotation ask.
UPDATE connector_tools t
SET declaration_policy = CASE
  WHEN c.template_tool_policies ->> t.name IN ('allow', 'ask', 'deny')
    THEN c.template_tool_policies ->> t.name
  WHEN t.spec #> '{annotations,readOnlyHint}' = 'true'::jsonb THEN 'allow'
  ELSE 'ask'
END
FROM connectors c
WHERE c.id = t.connector_id AND t.policy_source = 'admin' AND t.declaration_policy IS NULL;

CREATE OR REPLACE FUNCTION pg_temp.security_legacy_trim(v text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT btrim(v, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
$$;

-- Keep exact ordinary keys, including dormant keys. Recognized Git crossings have their own
-- target keys; this namespace does not name any ordinary tools or per-call tools.
CREATE TEMP TABLE IF NOT EXISTS legacy_security_deny_keys ON COMMIT DROP AS
SELECT o.id AS org_id, v.key #>> '{}' AS tool_key,
  CASE
    WHEN normalized.key = 'git:push' THEN '*'
    WHEN starts_with(normalized.key, 'git:push:') AND char_length(repo.target) <= 191
      AND repo.target COLLATE "C" ~ '^[a-z0-9_.-]+/[a-z0-9_.-]+$'
      AND split_part(repo.target, '/', 1) NOT IN ('.', '..')
      AND split_part(repo.target, '/', 2) NOT IN ('.', '..')
    THEN repo.target
  END AS git_target
FROM orgs o
CROSS JOIN LATERAL jsonb_array_elements(o.settings #> '{automations,forbiddenTools}') AS v(key)
-- Use locale-independent ASCII folding. Kelvin sign is the one non-ASCII character that
-- JavaScript lowercases to ASCII, so it too can participate in an old Git repository key.
CROSS JOIN LATERAL (
  SELECT lower(translate(pg_temp.security_legacy_trim(v.key #>> '{}'), U&'\212A', 'k') COLLATE "C") AS key
) AS normalized
CROSS JOIN LATERAL (SELECT regexp_replace(pg_temp.security_legacy_trim(substr(normalized.key, 10)), '[.]git$', '') AS target) AS repo
WHERE jsonb_typeof(v.key) = 'string'
  -- Match JavaScript's stored list limit, which counts astral characters as two code units.
  AND char_length(v.key #>> '{}') + char_length(regexp_replace(v.key #>> '{}', U&'[^\+010000-\+10FFFF]', '', 'g')) BETWEEN 1 AND 200;

WITH copied AS (
  SELECT id AS org_id, tool_key, 1 AS attended, 0 AS unattended, NULL::text AS actor
  FROM orgs CROSS JOIN (VALUES ('Bash'), ('Write'), ('Edit'), ('Deliver')) AS builtins(tool_key)
  WHERE settings ? 'sandboxToolPolicy' AND settings -> 'sandboxToolPolicy' <> '"allow"'::jsonb
  UNION ALL
  SELECT org_id, 'plugin__' || plugin || '__' || tool, 2, 0, updated_by
  FROM org_tool_switches WHERE NOT enabled
  UNION ALL
  SELECT c.org_id, 'mcp__' || c.slug || '__' || t.name,
    CASE t.default_policy WHEN 'deny' THEN 2 ELSE 1 END, 0, NULL
  FROM connectors c JOIN connector_tools t ON t.connector_id = c.id
  WHERE t.policy_source = 'admin' AND t.default_policy IN ('ask', 'deny')
  UNION ALL
  SELECT org_id, tool_key, 0, 2, NULL
  FROM legacy_security_deny_keys WHERE git_target IS NULL
)
INSERT INTO org_tool_policies (org_id, tool_key, policy, unattended_policy, updated_by)
SELECT org_id, tool_key, (ARRAY['allow', 'ask', 'deny'])[max(attended) + 1],
  (ARRAY['allow', 'ask', 'deny'])[max(unattended) + 1], max(actor)
FROM copied
-- A reapplication must not restore a rule the new representation removed.
WHERE NOT EXISTS (
  SELECT FROM pg_trigger
  WHERE tgrelid = 'orgs'::regclass AND tgname = 'org_security_legacy_settings_fence'
)
GROUP BY org_id, tool_key
ON CONFLICT (org_id, tool_key) DO NOTHING;

INSERT INTO org_git_push_denials (org_id, target)
SELECT DISTINCT org_id, git_target
FROM legacy_security_deny_keys
WHERE git_target IS NOT NULL AND NOT EXISTS (
  SELECT FROM pg_trigger
  WHERE tgrelid = 'orgs'::regclass AND tgname = 'org_security_legacy_settings_fence'
)
ON CONFLICT (org_id, target) DO NOTHING;

CREATE OR REPLACE FUNCTION fence_legacy_org_security_settings() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  old_settings jsonb;
  old_sandbox_policy jsonb;
  old_forbidden_tools jsonb;
  new_forbidden_tools jsonb;
  projected_forbidden_tools jsonb;
BEGIN
  old_settings := CASE WHEN TG_OP = 'INSERT' THEN '{}'::jsonb ELSE OLD.settings END;
  old_sandbox_policy := old_settings -> 'sandboxToolPolicy';
  old_forbidden_tools := old_settings #> '{automations,forbiddenTools}';
  new_forbidden_tools := NEW.settings #> '{automations,forbiddenTools}';
  -- Old replicas materialize defaults when writing unrelated settings. Keep an absent old key
  -- absent while accepting that harmless serialization. Every actual old policy change fails.
  IF old_settings -> 'sandboxToolPolicy' IS NULL AND NEW.settings -> 'sandboxToolPolicy' = '"allow"'::jsonb
  THEN NEW.settings := NEW.settings - 'sandboxToolPolicy'; END IF;
  IF old_settings #> '{automations,forbiddenTools}' IS NULL AND NEW.settings #> '{automations,forbiddenTools}' = '[]'::jsonb
  THEN NEW.settings := NEW.settings #- '{automations,forbiddenTools}'; END IF;

  -- The old settings writer serializes its read projection while changing unrelated settings.
  -- Accept that exact projection only by restoring the legacy values before checking the fence.
  IF TG_OP = 'UPDATE' AND
    ((old_settings - 'sandboxToolPolicy') #- '{automations,forbiddenTools}')
      IS DISTINCT FROM
    ((NEW.settings - 'sandboxToolPolicy') #- '{automations,forbiddenTools}')
  THEN
    IF old_sandbox_policy NOT IN ('"allow"'::jsonb, '"ask"'::jsonb)
      AND NEW.settings -> 'sandboxToolPolicy' = '"ask"'::jsonb
    THEN
      NEW.settings := jsonb_set(NEW.settings, '{sandboxToolPolicy}', old_sandbox_policy);
    END IF;
    IF jsonb_typeof(old_forbidden_tools) = 'array'
      AND jsonb_typeof(new_forbidden_tools) = 'array'
      AND old_forbidden_tools IS DISTINCT FROM new_forbidden_tools
    THEN
      SELECT coalesce(jsonb_agg(key ORDER BY position), '[]'::jsonb) INTO projected_forbidden_tools
      FROM (
        SELECT key, position
        FROM jsonb_array_elements(old_forbidden_tools) WITH ORDINALITY AS entry(key, position)
        WHERE jsonb_typeof(key) = 'string'
          AND char_length(key #>> '{}') + char_length(regexp_replace(key #>> '{}', U&'[^\+010000-\+10FFFF]', '', 'g')) BETWEEN 1 AND 200
        ORDER BY position
        LIMIT 500
      ) AS accepted;
      IF new_forbidden_tools = projected_forbidden_tools THEN
        NEW.settings := jsonb_set(NEW.settings, '{automations,forbiddenTools}', old_forbidden_tools);
      END IF;
    END IF;
  END IF;

  IF old_settings -> 'sandboxToolPolicy' IS DISTINCT FROM NEW.settings -> 'sandboxToolPolicy'
    OR old_settings #> '{automations,forbiddenTools}' IS DISTINCT FROM NEW.settings #> '{automations,forbiddenTools}'
  THEN
    RAISE EXCEPTION 'security policy moved; retry after the upgrade';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION fence_legacy_org_tool_switches() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- A removed organization no longer has a policy. Let its foreign key cascade finish.
    IF NOT EXISTS (SELECT FROM capybara.orgs WHERE id = OLD.org_id)
    THEN RETURN OLD; END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    -- The account foreign key may clear its audit reference without changing the policy.
    IF NEW.updated_by IS NULL AND OLD.updated_by IS NOT NULL
      AND (OLD.org_id, OLD.plugin, OLD.tool, OLD.enabled, OLD.updated_at)
        IS NOT DISTINCT FROM (NEW.org_id, NEW.plugin, NEW.tool, NEW.enabled, NEW.updated_at)
      AND NOT EXISTS (SELECT FROM capybara.accounts WHERE id = OLD.updated_by)
    THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'security policy moved; retry after the upgrade';
END
$$;

CREATE OR REPLACE FUNCTION fence_legacy_connector_tool_policy() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.policy_source = 'admin') OR
    (TG_OP = 'UPDATE' AND (OLD.policy_source = 'admin' OR NEW.policy_source = 'admin')
      AND (OLD.policy_source, OLD.default_policy) IS DISTINCT FROM (NEW.policy_source, NEW.default_policy))
  THEN
    RAISE EXCEPTION 'security policy moved; retry after the upgrade';
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER org_security_legacy_settings_fence
  BEFORE INSERT OR UPDATE OF settings ON orgs
  FOR EACH ROW EXECUTE FUNCTION fence_legacy_org_security_settings();

CREATE OR REPLACE TRIGGER org_security_legacy_switches_fence
  BEFORE INSERT OR UPDATE OR DELETE ON org_tool_switches
  FOR EACH ROW EXECUTE FUNCTION fence_legacy_org_tool_switches();

CREATE OR REPLACE TRIGGER org_security_legacy_connector_policy_fence
  BEFORE INSERT OR UPDATE OF policy_source, default_policy ON connector_tools
  FOR EACH ROW EXECUTE FUNCTION fence_legacy_connector_tool_policy();
