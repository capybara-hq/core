-- Personal sidebar pins per account and organization (bots and root conversations).
CREATE TABLE IF NOT EXISTS sidebar_pins (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('bot', 'conversation')),
  target_id text NOT NULL CHECK (target_id <> ''),
  pinned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, account_id, kind, target_id),
  FOREIGN KEY (org_id, account_id) REFERENCES memberships(org_id, account_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS sidebar_pins_member_order_idx
  ON sidebar_pins (org_id, account_id, pinned_at DESC, target_id ASC, kind ASC);

CREATE INDEX IF NOT EXISTS sidebar_pins_target_idx
  ON sidebar_pins (org_id, kind, target_id);

DROP POLICY IF EXISTS org_scope ON sidebar_pins;
CREATE POLICY org_scope ON sidebar_pins USING (rls_admits(org_id)) WITH CHECK (rls_admits(org_id));
ALTER TABLE sidebar_pins ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
