-- One display record per conversation. Stopped bindings and their dependencies are
-- pruned, so retain the exact grant revisions until replacement or conversation purge.
-- No historical backfill: old receipts do not establish admission order.
CREATE TABLE IF NOT EXISTS device_local_launches (
  org_id text NOT NULL,
  conversation_id text NOT NULL,
  account_id text NOT NULL,
  device_id text NOT NULL,
  machine_id uuid NOT NULL,
  epoch text NOT NULL,
  instance_id text NOT NULL,
  service text NOT NULL,
  digest text NOT NULL,
  placement_id text NOT NULL,
  tree_id text NOT NULL,
  binding_id text NOT NULL,
  mode_id text NOT NULL,
  mode_revision integer NOT NULL,
  host_consent_id text NOT NULL,
  host_consent_revision integer NOT NULL,
  service_consent_id text NOT NULL,
  service_consent_revision integer NOT NULL,
  outcome text,
  death_reported boolean NOT NULL,
  stop_acknowledged boolean NOT NULL,
  resume text CHECK (resume IN ('attempt', 'new_conversation', 'unknown')),
  PRIMARY KEY (org_id, conversation_id),
  FOREIGN KEY (org_id, conversation_id) REFERENCES conversations(org_id, id) ON DELETE CASCADE
);

DROP POLICY IF EXISTS org_scope ON device_local_launches;
CREATE POLICY org_scope ON device_local_launches USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE device_local_launches ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- A replica running the previous kernel can still reserve a new tree during
-- rollout. Clear old evidence in the reservation transaction for every writer.
-- New writers insert the fresh identity after binding its grant dependencies.
CREATE OR REPLACE FUNCTION clear_replaced_local_launch() RETURNS trigger
LANGUAGE plpgsql
SET search_path = capybara, pg_temp
AS $$
BEGIN
  DELETE FROM capybara.device_local_launches
    WHERE org_id = NEW.org_id AND conversation_id = NEW.conversation_id;
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER clear_replaced_local_launch AFTER INSERT ON device_work_bindings
  FOR EACH ROW WHEN (NEW.service = 'local-agents.agents' AND NEW.tree_id IS NOT NULL
    AND NEW.conversation_id IS NOT NULL AND NEW.status = 'dispatching')
  EXECUTE FUNCTION clear_replaced_local_launch();
