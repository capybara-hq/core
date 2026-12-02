DROP TRIGGER IF EXISTS org_security_legacy_settings_fence ON orgs;
DROP TRIGGER IF EXISTS org_security_legacy_connector_policy_fence ON connector_tools;

-- capybara:allow-destructive 0212 copied the rules and all replicas using the old switches have drained.
DROP TABLE IF EXISTS org_tool_switches;

DROP FUNCTION IF EXISTS fence_legacy_org_security_settings();
DROP FUNCTION IF EXISTS fence_legacy_org_tool_switches();
DROP FUNCTION IF EXISTS fence_legacy_connector_tool_policy();

UPDATE orgs
SET settings = CASE
    WHEN jsonb_typeof(settings -> 'automations') = 'object'
      THEN (settings - 'sandboxToolPolicy') #- '{automations,forbiddenTools}'
    ELSE settings - 'sandboxToolPolicy'
  END
WHERE jsonb_typeof(settings) = 'object' AND (
  settings ? 'sandboxToolPolicy'
  OR (jsonb_typeof(settings -> 'automations') = 'object' AND settings -> 'automations' ? 'forbiddenTools')
);

-- Keep the effective baseline that the expansion reader used. The outgoing release still reads
-- the nullable column alongside default_policy during the roll, so clear it after moving its value.
UPDATE connector_tools t
SET default_policy = COALESCE(t.declaration_policy, CASE
      WHEN t.policy_source <> 'admin' THEN t.default_policy
      WHEN c.template_tool_policies ->> t.name IN ('allow', 'ask', 'deny')
        THEN c.template_tool_policies ->> t.name
      WHEN t.spec #> '{annotations,readOnlyHint}' = 'true'::jsonb THEN 'allow'
      ELSE 'ask'
    END),
    policy_source = CASE
      WHEN t.policy_source <> 'admin' THEN t.policy_source
      WHEN c.template_tool_policies ->> t.name IN ('allow', 'ask', 'deny') THEN 'template'
      ELSE 'derived'
    END,
    declaration_policy = NULL
FROM connectors c
WHERE c.id = t.connector_id AND (t.policy_source = 'admin' OR t.declaration_policy IS NOT NULL);

ALTER TABLE connector_tools DROP CONSTRAINT IF EXISTS connector_tools_policy_source_check;
ALTER TABLE connector_tools ADD CONSTRAINT connector_tools_policy_source_check
  CHECK (policy_source IN ('derived', 'template'));
