---
"@capybara-hq/kernel": patch
---

Require a serving revision grant for each private endpoint alias used by an extension. Apply the same check to isolated setup probes and CLI object-store requests, and withdraw a revoked alias without disabling unrelated extension capabilities.
