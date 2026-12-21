---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Allow isolated extensions to use declared device services, loopback grants and site access
in catalog 22. Host services still require device full access. Remove the deviceAccessFixture
test switch and use the reviewed revision grant in the isolation harness.

During a rolling upgrade, catalog 21 replicas can stop or refuse host services approved
under catalog 22 with device full access alone. They fail closed until upgraded. This
temporary availability impact does not grant additional authority.
