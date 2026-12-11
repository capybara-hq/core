---
"@capybara-hq/kernel": patch
---

`ctx.net` reads an org's network allowances through the same per-replica cache keyed by the grant epoch as isolated destination checks, instead of querying PostgreSQL on every org-bound request. **Behavior change for in-process extensions:** a change to an org's network allowances (added or removed) now takes effect on every replica within the grant epoch's revocation bound (≤ 5 s), no longer on the very next request. A replica without a fresh grant epoch still reads PostgreSQL on every request.
