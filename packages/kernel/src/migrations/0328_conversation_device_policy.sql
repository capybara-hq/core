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

-- An older replica can clear a binding. Retain the original choice across that
-- gap so even a stale UPDATE cannot replace it with a different default.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS selected_device_id text;
CREATE OR REPLACE FUNCTION preserve_selected_device() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.device_policy = 'selected' AND NEW.device_policy = 'selected' THEN
    NEW.selected_device_id := COALESCE(OLD.selected_device_id, OLD.device_id);
    IF NEW.device_id IS NOT NULL AND NEW.device_id IS DISTINCT FROM NEW.selected_device_id THEN
      RAISE EXCEPTION 'Cannot replace the selected computer' USING ERRCODE = '23514';
    END IF;
  ELSE
    NEW.selected_device_id := NULL;
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS preserve_selected_device ON conversations;
CREATE TRIGGER preserve_selected_device
  BEFORE UPDATE OF device_id, device_policy, selected_device_id ON conversations
  FOR EACH ROW EXECUTE FUNCTION preserve_selected_device();
