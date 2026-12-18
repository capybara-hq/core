---
"@capybara-hq/kernel": patch
---

The isolation test seam gains `deviceAccessFixture` (5.1e): a named test plugin that declares
device access is admitted to the isolated tier, and the execution decision drops only the server
forcing keys of `permissions.deviceaccess`, `.loopbackports` and `.siteaccess` for it. The isolated
child's `ctx.deviceAccess` refuses every method without a broker frame instead of throwing when the
group is read. Production placement is unchanged.
