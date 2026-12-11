-- The isolated broker caches each org's network policy per grant epoch (plan task 2.7c, network
-- policy cache): a change to an org's network allowances advances the epoch, so every replica
-- reads the new policy within the 5 s revocation bound. Use the deferred epoch bump from 0234;
-- the creation audit columns alone do not change the policy.
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS grant_epoch ON org_network_allowances;
CREATE CONSTRAINT TRIGGER grant_epoch
  AFTER INSERT OR UPDATE OR DELETE ON org_network_allowances
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_extension_grant_epoch(
    'created_at', 'created_by'
  );

DROP TRIGGER IF EXISTS grant_epoch_truncate ON org_network_allowances;
CREATE TRIGGER grant_epoch_truncate AFTER TRUNCATE ON org_network_allowances
  FOR EACH STATEMENT EXECUTE FUNCTION bump_extension_grant_epoch();
