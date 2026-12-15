---
"@capybara-hq/kernel": patch
---

Withdraw device grants and directories when their target or policy changes. Block provider re-enablement until each organization finishes cleanup.

Migration 0281 records each withdrawal generation and its progress so another worker can resume an interrupted page.
