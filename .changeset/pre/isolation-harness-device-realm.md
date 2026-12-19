---
"@capybara-hq/testing": patch
---

The isolation harness accepts the `deviceAccessFixture` admission. It then records a revision's
reviewed device realm in its grant, so a plugin with host services (Local Agents) can run on the
isolated tier with its server isolated. The server realm is still never granted.
