-- The audit log's actor filter and actor options (table pagination spec §3): one org's (or, with
-- org_id IS NULL, the platform's) events by one account, newest first, and the distinct accounts
-- and tokens that acted, read by a skip scan. The indexes are not partial on org_id, so the same
-- index serves `org_id = $1` and `org_id IS NULL`. The time filter needs no new index: 0003's
-- audit_events_org_at_idx (org_id, at DESC) is not partial either and serves both scopes.
-- Plain CREATE INDEX: the migrator runs each file in a transaction.
CREATE INDEX IF NOT EXISTS audit_events_actor_idx
  ON audit_events (org_id, actor_account_id, id DESC);

-- Events done with an access token (a small share of the log): the token filter and the token
-- options.
CREATE INDEX IF NOT EXISTS audit_events_token_idx
  ON audit_events (org_id, actor_token_id, id DESC) WHERE actor_token_id IS NOT NULL;

-- The object filter (q): a target id matched exactly, or against the ids a name semi-join finds,
-- within the scope, newest first.
CREATE INDEX IF NOT EXISTS audit_events_target_idx
  ON audit_events (org_id, target, id DESC);
