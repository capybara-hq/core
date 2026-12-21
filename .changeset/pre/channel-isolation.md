---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Catalog 20 admits channel@1 in isolation. Once every live replica reaches catalog 20, the kernel retires the channel forcing key. Other full-access requirements still apply. The isolation test harness rejects the removed `channelFixture` admission flag.
