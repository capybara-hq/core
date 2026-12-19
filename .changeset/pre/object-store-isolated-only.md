---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

Object storage runs only in the isolated extension tier. A replica without
`extensionHost.isolation` refuses its object store and does not start. Any other `object-store@1`
provider beside the required bootstrap store is refused, not elected. The CLI no longer sets up
object storage: `capybara bootstrap` leaves entries whose files need it to the next kernel start,
and `capybara plugins import` refuses them (import from `/admin/plugins`). The isolation harness's
`storage` option accepts only `{ isolated: true, s3 }` and installs the brokered store.
Isolated dual replicas also offer `replica.createOrg(owner, plugins)` (an org created through the
kernel's route with `plugins` switched on) and `replica.callTool(call)` (a tool of an isolated
plugin called through its isolated lane, as the runtime would).
