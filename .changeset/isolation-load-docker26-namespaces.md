---
"@capybara-hq/testing": patch
---

isolation-load `--reference-host`: on Docker before 27, read the dockerd's containerd namespaces from its process (command line and `--config-file`), failing closed; the README's deployment-host procedure adds a temporary harness user, a dedicated remap account, no forwarding and before/after account snapshots.
