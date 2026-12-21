-- Platform-wide active checks shared by replicas in one deployment.
CREATE TABLE IF NOT EXISTS extension_kubernetes_probe (
 deployment_id text PRIMARY KEY,
 cluster_uid text NOT NULL,
 namespace text NOT NULL,
 policy_digest text NOT NULL,
 ok boolean NOT NULL,
 failed_check text CHECK (failed_check IN ('api_access','runtime_class','admission_policy','network_policy','image','postgres_socket')),
 checked_at timestamptz NOT NULL,
 CHECK (ok = (failed_check IS NULL))
);

ALTER TABLE extension_replica_isolation
 DROP CONSTRAINT IF EXISTS extension_replica_isolation_failed_check_check;
ALTER TABLE extension_replica_isolation
 ADD CONSTRAINT extension_replica_isolation_failed_check_check CHECK (
 failed_check IN ('guard_reachability','engine_runtime','image','postgres_socket',
                  'api_access','runtime_class','admission_policy','network_policy')
 );
