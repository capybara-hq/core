---
"@capybara-hq/kernel": patch
---

An isolated child's `ctx.deviceAccess.reportBlockedHosts`, `requestSiteAccess` and tool-scoped
`siteGrants` are brokered to the host, which runs them with the invocation's own live tool call
(a call identity the invocation does not hold is refused). `siteGrants` reads the acting account
and the live conversation only. Errors cross as `DeviceAccessError` with the fixed broker message.
Report frames follow the per-invocation limits (32 frames, 64 hosts per frame, 256 hosts), past
which they are dropped, and they settle before the invocation's result. Watcher runs drop reports
and refuse site calls. The other methods still refuse without a frame. Placement still isolates
such a revision only under the isolation test seam.
