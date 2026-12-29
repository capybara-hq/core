-- The relay removes its outbox row before Stop reaches the device. Retain only
-- positions in the conversation log, coalescing clicks on the same message.
CREATE TABLE IF NOT EXISTS local_stop_intents (
  org_id text NOT NULL,
  conversation_id text NOT NULL,
  message_seq bigint NOT NULL CHECK (message_seq > 0),
  -- A send dropped before admission cannot be the stopped turn. Preserve
  -- its position for late retries and any click owed to the preceding turn.
  undispatched boolean NOT NULL DEFAULT false,
  click_seq bigint CHECK (click_seq >= message_seq),
  CHECK (click_seq IS NOT NULL OR undispatched),
  PRIMARY KEY (org_id, conversation_id, message_seq),
  FOREIGN KEY (org_id, conversation_id) REFERENCES conversations(org_id, id) ON DELETE CASCADE
);

DROP POLICY IF EXISTS org_scope ON local_stop_intents;
CREATE POLICY org_scope ON local_stop_intents USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE local_stop_intents ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
