---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": minor
---

Isolated extension grants follow a deployment grant epoch instead of a 60 s TTL: a revocation
reaches every replica within 5 s even when its bus hint is lost, and a replica that cannot read
the epoch refuses new isolated calls. New settings `extensionHost.capacity.grantEpochMaxAgeMs`
and `extensionHost.capacity.grantCacheEntries`; migration 0234 adds `extension_grant_epoch`.
