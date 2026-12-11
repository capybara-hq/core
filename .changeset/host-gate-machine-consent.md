---
"@capybara-hq/kernel": minor
"@capybara-hq/testing": minor
"@capybara-hq/capybara": patch
---

The host gate follows the machine's consent (device model simplification, phase 1). The kernel
records the consent a machine reports in its hello and in `consent` events (only a higher revision,
audited `device.consent_reported`), refuses host services at once when the owner set them to never,
and maps the machine's consent refusals to fixed texts. Platform and org ceilings, project reach and
outside-sandbox settings no longer close the gate or stop host services. A host service's stop is
now also owed when the machine's consent withdraws it and when the extension's revision grant stops
covering it (revoked whole, its `permissions.deviceaccess.host:*` key revoked, or any other change
out of a live grant). `@capybara-hq/testing`: `setFakeHostRefusal` sets the reason a fake machine
refuses a host start with.
