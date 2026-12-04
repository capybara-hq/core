---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Re-importing a plugin right after deleting it no longer fails with 500: the re-import's relink of
the deleted plugin's connectors and the delete's owed uninstall locked the same connector rows in
opposite orders and deadlocked. Every writer that changes several connectors of a plugin now locks
them in id order first.
