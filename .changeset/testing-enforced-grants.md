---
"@capybara-hq/testing": patch
---

`truncateTables` keeps the revision grants (and so the extension installs) when the truncation
reaches `accounts`, directly or through the cascade: their approver is nulled as a DELETE would.
`withFixturePurposes` reaches fields behind `.prefault()` and keeps a config object's metadata.
