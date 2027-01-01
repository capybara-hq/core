-- Only live interactive follow-ups. The log owns text and final results.
CREATE TABLE IF NOT EXISTS local_send_windows (
  org_id text NOT NULL,
  conversation_id text NOT NULL,
  delivery_seq bigint NOT NULL CHECK (delivery_seq > 1),
  message_seq bigint NOT NULL CHECK (message_seq > 0),
  message_id text NOT NULL,
  machine_id text NOT NULL,
  epoch text NOT NULL,
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','waiting','claimed','closed')),
  wake_at timestamptz,
  PRIMARY KEY (org_id, conversation_id, delivery_seq),
  UNIQUE (org_id, conversation_id, message_id),
  FOREIGN KEY (org_id, conversation_id) REFERENCES conversations(org_id, id) ON DELETE CASCADE
);
DROP POLICY IF EXISTS org_scope ON local_send_windows;
CREATE POLICY org_scope ON local_send_windows USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE local_send_windows ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
