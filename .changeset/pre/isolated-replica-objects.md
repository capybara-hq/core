---
"@capybara-hq/testing": patch
---

Isolated dual replicas: `replica.objects(command)` runs a call on the replica's kernel object
storage (`StorageService`, with the kernel's key prefix for a kernel, plugin or deployment scope)
through the generated isolated store, including held writes and reads that stay in flight until a
revocation aborts them (#1519).
