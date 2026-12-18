---
"@capybara-hq/capybara": patch
---

Breaking: object storage runs only in the isolated tier once the isolated `object-store-s3`
0.1.0-rc.18 is pinned. There is no migration path: reset the database and bucket, configure the
isolation host and storage again (`docs/deploy/upgrade.md`, "Breaking: object storage runs only
isolated"; #1519).
