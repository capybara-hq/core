---
"@capybara-hq/kernel": patch
---

An isolated child's tool `ctx.deviceAccess.loopbackPorts` is brokered through one loopback listing
per invocation. The listing is bound to the live tool call, the owner's conversation, its root and
the root's bound device. The backend lookup compares that expected key before it reads a row and
never follows a replacement. Each read rechecks the live scope, the revision and its permission
lease. It also compares a PG change history: table `device_listing_changes`, advanced by triggers
under the standard org RLS policy and swept an hour after its entity is gone. That history is the
last read before delivery; a synchronous check in the same job then confirms the revision is
still live and the bound provider still loaded at the version it had at bind. A provider's
deployment config now advances the grant epoch, and the root's automation advances its history. Watchers, gateway roles and superseded revisions are refused.
