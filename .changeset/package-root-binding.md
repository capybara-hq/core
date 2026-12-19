---
"@capybara-hq/kernel": patch
---

A reused unpacked package root is bound to the verified package: every sync reads the package
bytes (checked against the recorded sha256) and reuses the root only when its files equal the
digests derived from them. A root swapped in from another archive with a self-consistent marker
is unpacked again instead of loaded.
