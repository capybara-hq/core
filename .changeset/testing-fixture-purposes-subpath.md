---
"@capybara-hq/testing": patch
---

`withFixturePurposes` and `FIXTURE_PURPOSES_SOURCE` are also exported from
`@capybara-hq/testing/fixture-purposes`, a subpath without imports, so a plugin package builder
can use them without loading the kernel through the package index.
