-- Keep the exact local provider generation separately from the kernel's incarnation timestamp.
CREATE TABLE IF NOT EXISTS device_instance_retirement_identities (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  provider text NOT NULL,
  instance_generation text NOT NULL CHECK (instance_generation ~ '^[1-9][0-9]{0,15}$'),
  provider_generation text NOT NULL CHECK (provider_generation ~ '^[1-9][0-9]{0,15}$'),
  PRIMARY KEY (org_id, device_id, provider, instance_generation),
  UNIQUE (org_id, device_id, provider, provider_generation)
);

DROP POLICY IF EXISTS org_scope ON device_instance_retirement_identities;
CREATE POLICY org_scope ON device_instance_retirement_identities
  USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
