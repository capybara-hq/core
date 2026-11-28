-- Keep the exact local provider generation separately from the kernel's incarnation timestamp.
CREATE TABLE IF NOT EXISTS device_instance_retirement_identities (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  provider text NOT NULL,
  instance_generation text NOT NULL CHECK (instance_generation ~ '^[1-9][0-9]{0,15}$'),
  provider_generation text NOT NULL CHECK (provider_generation ~ '^[1-9][0-9]{0,15}$'),
  -- Kept separately from unconditional provider destruction evidence.
  attested_at timestamptz,
  PRIMARY KEY (org_id, device_id, provider, instance_generation),
  UNIQUE (org_id, device_id, provider, provider_generation)
);

DROP POLICY IF EXISTS org_scope ON device_instance_retirement_identities;
CREATE POLICY org_scope ON device_instance_retirement_identities
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));

-- Older workers also add members. Reopen a proof-based resolution atomically with any addition,
-- so the existing finisher can never inherit authority for a member the check did not validate.
CREATE OR REPLACE FUNCTION reopen_local_retirement_proof() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  UPDATE device_retirement_obligations AS o
  SET state = 'quarantined', resolution = NULL, resolved_at = NULL,
      reason = 'a retirement member has yet to be covered by checked machine evidence'
  WHERE o.id = NEW.obligation_id
    AND o.provider = 'device-local'
    AND o.state = 'resolved'
    AND o.resolution = 'provider-destroyed'
    AND EXISTS (
      SELECT 1 FROM device_instance_retirement_identities AS i
      WHERE i.org_id = o.org_id AND i.device_id = o.device_id AND i.provider = o.provider
        AND i.instance_generation = o.instance_generation AND i.attested_at IS NOT NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM device_instance_destructions AS d
      WHERE d.device_id = o.device_id AND d.provider = o.provider
        AND d.instance_generation = o.instance_generation
    );
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER device_retirement_proof_new_member
  AFTER INSERT ON device_retirement_members
  FOR EACH ROW EXECUTE FUNCTION reopen_local_retirement_proof();
