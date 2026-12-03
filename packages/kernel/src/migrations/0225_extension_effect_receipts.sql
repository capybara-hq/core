CREATE TABLE IF NOT EXISTS extension_effect_receipts (
  org_id text NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  plugin text NOT NULL,
  kind text NOT NULL,
  effect_key text NOT NULL,
  payload_hash text NOT NULL,
  result jsonb NOT NULL DEFAULT 'null'::jsonb,
  PRIMARY KEY (org_id, plugin, kind, effect_key)
);

DROP POLICY IF EXISTS org_scope ON extension_effect_receipts;
CREATE POLICY org_scope ON extension_effect_receipts
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

-- Cancellation survives a hard delete of the organization. The digest contains no effect data.
CREATE TABLE IF NOT EXISTS extension_effect_cancellations (
  id text PRIMARY KEY,
  plugin text NOT NULL,
  reason text NOT NULL,
  cancelled_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS outbox_extension_effect_reference
  ON outbox ((data->>'plugin'), (data->>'rowId'))
  WHERE job_name = 'extension-effect-redrive';
