-- Page-number reads of the server-paged tables (table pagination
-- spec §2.3): each orders by a stable key ending in the id, and these indexes serve that order
-- (the count stops at 10,001 rows, the offset at 10,000).
-- Plain CREATE INDEX: the migrator runs each file in a transaction.

-- The platform's accounts, newest first.
CREATE INDEX IF NOT EXISTS accounts_created_idx ON accounts (created_at DESC, id DESC);

-- Every org's live agents and connectors, newest first (the super admin's lists, across orgs
-- unless an org filter is given).
CREATE INDEX IF NOT EXISTS agents_created_idx
  ON agents (created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS connectors_created_idx
  ON connectors (created_at DESC, id DESC) WHERE deleted_at IS NULL;

-- An org's conversations of one kind, last active first (the trajectory list of an org admin;
-- one agent's list uses conversations_agent_idx).
CREATE INDEX IF NOT EXISTS conversations_org_kind_updated_idx
  ON conversations (org_id, kind, updated_at DESC, id DESC);

-- An org's members by join time, its invitations newest first, and its live automations newest
-- first (the members, invitations and automations pages; one creator's automations use
-- automations_account_idx). An eval set's runs use eval_runs_set_idx (set_id, created_at DESC).
CREATE INDEX IF NOT EXISTS memberships_org_joined_idx
  ON memberships (org_id, created_at, account_id);
CREATE INDEX IF NOT EXISTS invitations_org_created_idx
  ON invitations (org_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS automations_org_created_idx
  ON automations (org_id, created_at DESC, id) WHERE deleted_at IS NULL;

-- The platform's live orgs, newest first (the super admin's orgs list).
CREATE INDEX IF NOT EXISTS orgs_created_idx
  ON orgs (created_at DESC, id DESC) WHERE deleted_at IS NULL;
