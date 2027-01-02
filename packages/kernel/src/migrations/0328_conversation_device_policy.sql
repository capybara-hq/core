-- Legacy writers omit the policy and may clear a binding. A selected root with
-- no device must fail closed at admission instead of acquiring a replacement.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS device_policy text
  CHECK (device_policy IN ('auto', 'none', 'selected')
    AND (device_policy <> 'none' OR
      (device_id IS NULL AND project_name IS NULL AND project_path IS NULL))
  );

UPDATE conversations SET device_policy = CASE
  WHEN parent_conversation_id IS NULL AND device_id IS NOT NULL THEN 'selected'
  ELSE 'auto' END
WHERE device_policy IS NULL;
ALTER TABLE conversations ALTER COLUMN device_policy SET DEFAULT 'auto',
  ALTER COLUMN device_policy SET NOT NULL;

-- Outstanding viewer listings must observe every change to their trusted root.
DROP TRIGGER IF EXISTS device_listing_change ON conversations;
CREATE TRIGGER device_listing_change
  AFTER UPDATE OF account_id, device_id, parent_conversation_id, deleted_at, automation_id, device_policy, kind, agent_id OR DELETE ON conversations
  FOR EACH ROW EXECUTE FUNCTION bump_device_listing_change('conversation', 'account_id', 'device_id', 'parent_conversation_id', 'deleted_at', 'automation_id', 'device_policy', 'kind', 'agent_id');
