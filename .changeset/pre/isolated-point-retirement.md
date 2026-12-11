---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

When the permission catalog marks an extension point isolatable, the kernel now retires that
point's forcing keys (the provider's `execution.provider.unsupported:<point>`, a consumer's
declaration key) from live revision grants, with the server full access whose last forcing key
they were, audited as `extension.full_access_retired`. It waits until every live replica reports a
catalog version at least the one that marked the point (`ISOLATED_SINCE` in the SDK; each replica
reports its version in `extension_replica_isolation.catalog_version`): a live replica without a
reported version, or a failed read, retires nothing, so a rolling upgrade never sends a revision
back to review on a replica still on an older catalog. A version counts only when the replica's
last row write reported it (`catalog_reported_at` equal to the heartbeat), so an older image that
reuses a replica id does not inherit the newer version. A limit of that window: an older replica whose heartbeat has lapsed
for longer (stalled, not stopped) counts as gone, and the keys may retire before it is replaced.
