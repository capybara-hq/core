-- External conversations (local agents spec 2026-12-01, Part 2): a conversation the person holds
-- with a `conversation-target@1` target (a local agent on their device). The kernel mirrors it and
-- never runs it, so it has no agent.
-- - kind gains 'external'; agent_id becomes nullable: null exactly for 'external', which names its
--   target in `external` ({ extension, targetKey, label }) instead (one CHECK).
-- - external_state: what the target last reported (running / waiting / idle / ended).
-- - external_delivered_seq: the highest `external_user_message.deliverySeq` handed to the target;
--   -1 (written only by the kernel) marks a conversation whose `start` was dropped after its retries.
-- Additive only: the new columns have a default or are nullable and the CHECKs admit every
-- existing row, so a running older version keeps working during a rolling upgrade (it never
-- writes 'external' and always writes an agent).
-- The widened kind CHECK is re-added NOT VALID: the old CHECK implies the new one, so existing
-- rows need no scan. The shape CHECK is new, so it is added NOT VALID and then validated: the scan
-- proves every existing row (all of them have an agent and no target) fits it.

-- capybara:allow-destructive the CHECK is re-added with one more allowed value in the same transaction
ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_kind_check;
ALTER TABLE conversations ADD CONSTRAINT conversations_kind_check
  CHECK (kind IN ('chat', 'eval', 'subagent', 'external')) NOT VALID;

ALTER TABLE conversations ALTER COLUMN agent_id DROP NOT NULL;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS external jsonb;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS external_state text NOT NULL DEFAULT 'idle'
  CONSTRAINT conversations_external_state_check
  CHECK (external_state IN ('running', 'waiting', 'idle', 'ended'));
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS external_delivered_seq bigint NOT NULL DEFAULT 0;

ALTER TABLE conversations DROP CONSTRAINT IF EXISTS conversations_external_shape;
ALTER TABLE conversations ADD CONSTRAINT conversations_external_shape CHECK (
  kind = 'external' AND agent_id IS NULL AND external IS NOT NULL
  OR kind <> 'external' AND agent_id IS NOT NULL AND external IS NULL
) NOT VALID;
ALTER TABLE conversations VALIDATE CONSTRAINT conversations_external_shape;
