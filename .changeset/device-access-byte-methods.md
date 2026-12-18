---
"@capybara-hq/kernel": patch
---

An isolated child's `ctx.deviceAccess.request` and `ensureService` are brokered to the host with
the invocation's own live tool call. A body or service files above one 64 KiB chunk travel as an
upload bound to the invocation, and a large answer is read back in chunks. Each upload and answer
holds at most `DEVICE_SERVICE_MAX_MESSAGE` bytes, at most two are open per invocation, and each is
reserved whole in the replica's codec sink budget and released when it is taken, read, refused or
the invocation ends. Chunks must arrive in order. Service files cross as an ordered manifest
(paths checked, the entry among them, env names as the device provider codec allows). The
timeout never passes the invocation's deadline. A watcher run sends only `ifRunning` requests,
with the watcher's own call, and drops its reports.
