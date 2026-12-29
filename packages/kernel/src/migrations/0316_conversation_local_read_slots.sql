-- The latest attempt per method, including failed attempts. No observation or grant is stored.
CREATE TABLE IF NOT EXISTS conversation_local_read_slots (
  org_id text NOT NULL,
  conversation_id text NOT NULL,
  account_id text NOT NULL,
  device_id text NOT NULL,
  method text NOT NULL CHECK (method IN ('readLocalCommands', 'readLocalGoal')),
  sequence bigint NOT NULL CHECK (sequence > 0),
  request_id uuid NOT NULL,
  started_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at = started_at + interval '30 seconds'),
  finished boolean NOT NULL DEFAULT false,
  PRIMARY KEY (org_id, conversation_id, method),
  FOREIGN KEY (org_id, conversation_id) REFERENCES conversations(org_id, id) ON DELETE CASCADE
);

DROP POLICY IF EXISTS org_scope ON conversation_local_read_slots;
CREATE POLICY org_scope ON conversation_local_read_slots USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE conversation_local_read_slots ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
