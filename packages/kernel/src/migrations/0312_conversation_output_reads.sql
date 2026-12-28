-- Start clear. Only a new live answer establishes a position for the current owner.
CREATE TABLE IF NOT EXISTS conversation_output_reads (
  org_id text NOT NULL,
  conversation_id text NOT NULL,
  account_id text NOT NULL,
  latest_seq bigint NOT NULL CHECK (latest_seq > 0),
  read_seq bigint NOT NULL DEFAULT 0 CHECK (read_seq BETWEEN 0 AND latest_seq),
  PRIMARY KEY (org_id, conversation_id, account_id),
  FOREIGN KEY (org_id, conversation_id) REFERENCES conversations(org_id, id) ON DELETE CASCADE
);

DROP POLICY IF EXISTS org_scope ON conversation_output_reads;
CREATE POLICY org_scope ON conversation_output_reads USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE conversation_output_reads ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
