---
"@capybara-hq/kernel": patch
---

Isolated device-local execs: the reconcile job reads an uncertain command's status through a seventh narrow owner entry (`operationReconcile`), pinned to the operation's own tag, device, account and unresolved state; it never reads as the worker.
