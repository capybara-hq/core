---
"@capybara-hq/kernel": minor
"@capybara-hq/testing": minor
---

Add E2B lifecycle and v2 agent work behind the isolated device provider fixture. The kernel
pins each private envd destination, records network writers and stop requests, and resolves
name-based cleanup through the allocation ledger. The E2B fake supports streamed input,
network readback and an injectable supervisor for transport tests.
