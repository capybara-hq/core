---
"@capybara-hq/capybara": patch
---

The personal installer starts its containers through Compose, so versions that copy secrets at
start (such as 5.8.1) deliver them, and it accepts the capability name Docker Engine 29 reports.
Postgres can read its local authentication file under Compose 2.34.0 too.
