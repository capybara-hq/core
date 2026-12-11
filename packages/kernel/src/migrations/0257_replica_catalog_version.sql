-- Each replica reports the permission catalog version it runs (extension permission model plan
-- task 2.5b). Marking an extension point isolatable retires its provider forcing key from live
-- grants, which a replica still on an older catalog would read as an uncovered key and send the
-- revision back to review. The retirement therefore waits until every live replica reports at
-- least the version that marked the point. NULL: a replica from before this column, which reports
-- nothing and keeps the retirement closed until it is gone.
ALTER TABLE extension_replica_isolation ADD COLUMN IF NOT EXISTS catalog_version integer;
-- When the replica last wrote its catalog version: written with heartbeat_at from the same now() on
-- each of its isolation row writes. A version counts only while the two are equal: an older image
-- that takes over a row (a reused replica id after a rollback) refreshes the heartbeat but not this,
-- so the version the newer image left behind stops counting at once instead of overstating the
-- replica's catalog.
ALTER TABLE extension_replica_isolation ADD COLUMN IF NOT EXISTS catalog_reported_at timestamptz;
