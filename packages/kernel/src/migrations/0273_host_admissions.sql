-- The generation survives the deletion of the process row after a confirmed stop.
CREATE TABLE IF NOT EXISTS device_service_placements (
  org_id text NOT NULL, device_id text NOT NULL, extension text NOT NULL, service text NOT NULL,
  account_id text NOT NULL, machine_id uuid NOT NULL, epoch text NOT NULL, digest text NOT NULL,
  placement_id text NOT NULL UNIQUE, generation integer NOT NULL CHECK (generation > 0),
  status text NOT NULL CHECK (status IN ('installing','ready','sealed','retiring','retired','stopped')),
  rotation_from text, next_spec jsonb, spec jsonb NOT NULL, reservations integer NOT NULL DEFAULT 0 CHECK (reservations BETWEEN 0 AND 4096),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id,device_id,extension,service)
);

-- Only the server supplies the immutable intent. Never store a prompt or daemon reply here.
CREATE TABLE IF NOT EXISTS device_host_decisions (
  id text PRIMARY KEY, org_id text NOT NULL, device_id text NOT NULL, account_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('start','request','message')),
  conversation_id text, placement_id text, tree_id text, turn_id text, request_id text,
  scope jsonb NOT NULL, decision jsonb, expires_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz, dispatched_at timestamptz
);
CREATE INDEX IF NOT EXISTS host_tree_pending ON device_host_decisions(org_id,tree_id) WHERE closed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS host_request_once ON device_host_decisions(org_id,conversation_id,request_id) WHERE kind='request';
CREATE UNIQUE INDEX IF NOT EXISTS host_turn_once ON device_host_decisions(org_id,conversation_id,turn_id) WHERE kind='message';
DROP POLICY IF EXISTS org_scope ON device_service_placements;
CREATE POLICY org_scope ON device_service_placements USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_service_placements ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_scope ON device_host_decisions;
CREATE POLICY org_scope ON device_host_decisions USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_host_decisions ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- Unattributed legacy debt can only be settled by the original authenticated machine.
ALTER TABLE device_host_services ADD COLUMN IF NOT EXISTS placement_id text;
