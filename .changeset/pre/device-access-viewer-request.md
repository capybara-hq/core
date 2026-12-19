---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
---

`ctx.deviceAccess.request` takes a viewer's `DeviceAccessScope` instead of a tool call inside a
unary route handler serving that verified viewer: the kernel checks the scope against the route's
viewer field by field, always runs it `ifRunning`, cuts its timeout to the route's remaining
budget, and refuses `not_owner` anywhere else. A Browser request made with a tool call context
that is not a live tool call is refused (the panel uses the scope form). An `ifRunning` request no
longer binds a device to a conversation without one. A unary route's device access budget counts
from the request's receipt, in process too, and a clamped loopback refresh leaves the answer a
second. The route device access seam is host-only, and an expired embed caller is refused at use.
