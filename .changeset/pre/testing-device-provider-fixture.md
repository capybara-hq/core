---
"@capybara-hq/testing": patch
---

`@capybara-hq/testing/isolation` accepts the kernel's `deviceProviderFixture` and `channelFixture`
admission flags and maps them to `device-provider@2` and `channel@1`, so plugin isolated tests can
admit a device provider or a channel before the catalog marks the point.
