-- Deployment-wide evidence awaiting report generation. Account and org erasure redact the payload.
CREATE TABLE IF NOT EXISTS extension_kill_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  evidence jsonb NOT NULL
);
