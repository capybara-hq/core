-- Isolated extension usage counters (isolation capacity spec 2026-12-04, §7 "Usage counters";
-- plan task 1.2c). Each replica counts invocations, busy lane time, stream frames, broker
-- callbacks by family and ctx.net bytes out and in per (org, plugin) in memory and flushes them every 10 s
-- as additive upserts into hourly buckets, so concurrent replicas never overwrite each other.
-- These are capacity and usage-trend counters, not a ledger: a crashed replica loses at most its
-- unflushed window. Model and storage usage keep their own records and are not repeated here.
--
-- One row per (org, plugin, hour, counter). Counter names: invocations, busy_lane_ms,
-- stream_frames, net_bytes_out, net_bytes_in and broker.<family> (broker.kv, broker.net, ...).
CREATE TABLE IF NOT EXISTS extension_usage (
  org_id text NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  plugin text NOT NULL,
  hour timestamptz NOT NULL CHECK (hour = date_trunc('hour', hour)),
  counter text NOT NULL CHECK (counter ~ '^[a-z_]{1,32}(\.[a-z]{1,16})?$'),
  amount bigint NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (org_id, plugin, hour, counter)
);

-- Deployment-wide saturation views read by time range first.
CREATE INDEX IF NOT EXISTS extension_usage_hour_idx ON extension_usage (hour, plugin);

DROP POLICY IF EXISTS org_scope ON extension_usage;
CREATE POLICY org_scope ON extension_usage
  USING (rls_admits(org_id, (SELECT rls_scope_unrestricted()),
    (SELECT pg_catalog.current_setting('capybara.org_id', true))))
  WITH CHECK (rls_admits(org_id, (SELECT rls_scope_unrestricted()),
    (SELECT pg_catalog.current_setting('capybara.org_id', true))));
ALTER TABLE extension_usage ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;

-- Flush batches already applied. A flush whose outcome is unknown (the connection dropped around
-- the commit) is retried with the same id; the batch row makes the retry a no-op when the first
-- attempt committed, so a batch never counts twice. Deployment state with no org_id; replicas
-- delete rows older than a day.
CREATE TABLE IF NOT EXISTS extension_usage_batches (
  id text PRIMARY KEY,
  flushed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS extension_usage_batches_flushed_idx
  ON extension_usage_batches (flushed_at);
