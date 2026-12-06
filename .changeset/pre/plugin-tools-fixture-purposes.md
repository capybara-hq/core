---
"@capybara-hq/plugin-tools": patch
---

`capybara-plugin check` reports `perm-purpose-fixture` (an error) when a package that is not
private carries a purpose generated for test fixtures ("Test fixture: …" / "测试夹具：…",
`@capybara-hq/testing`'s `withFixturePurposes`): that text must never reach a real review.
