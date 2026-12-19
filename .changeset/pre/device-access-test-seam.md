---
"@capybara-hq/kernel": patch
---

The isolation test seam gains `deviceAccessFixture` (5.1e): a named test plugin that declares
device access is admitted to the isolated tier, and the execution decision drops only the server
forcing keys of `permissions.deviceaccess`, `.loopbackports` and `.siteaccess` for it (host services
stay refused). Every isolated child's `ctx.deviceAccess` is now a frozen object whose methods refuse
with `DeviceAccessError` `capability_missing` and no broker frame, instead of a getter that throws
when the group is read. Production placement is unchanged.
