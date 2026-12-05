-- Each replica's isolation supervisor readiness and shadow execution placements (extension
-- permission model plan task 1.4j). The supervisor probe and the 1.3b shadow placements run per
-- replica; the isolation status route and permission reviews read them deployment-wide, so each
-- replica writes its row after its probe and convergence, refreshes it with its heartbeat and
-- deletes it on a clean stop; rows of a replica whose heartbeat went stale are pruned like
-- extension_replica_status. Deployment-wide state: no org_id, so no row level security.
CREATE TABLE IF NOT EXISTS extension_replica_isolation (
  replica_id text PRIMARY KEY,
  -- 'available' or 'failing' as the replica's last probe saw it; 'not_configured' for a replica
  -- without extensionHost.isolation (it probes nothing and still records its shadow placements)
  state text NOT NULL CHECK (state IN ('available', 'failing', 'not_configured')),
  -- the first supervisor check that failed, with the kernel's English message
  failed_check text CHECK (
    failed_check IS NULL
    OR failed_check IN ('guard_reachability', 'engine_runtime', 'image', 'postgres_socket')
  ),
  message text,
  CHECK ((state = 'failing') = (failed_check IS NOT NULL)),
  -- the replica's shadow execution placements of its last convergence (1.3b), a JSON array
  shadow jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(shadow) = 'array'),
  http_replica_id text,
  -- when the last probe ran (null when not configured)
  probed_at timestamptz,
  heartbeat_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS extension_replica_isolation_heartbeat_idx
  ON extension_replica_isolation (heartbeat_at);
