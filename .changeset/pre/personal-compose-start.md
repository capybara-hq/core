---
"@capybara-hq/capybara": patch
---

The personal installer starts its containers through Compose, so versions that copy secrets at
start (such as 5.8.1) deliver them, and it accepts the capability name Docker Engine 29 reports.
Under Compose 2.34.0, Postgres and the storage gateway can now read their mounted files.
