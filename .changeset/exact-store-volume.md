---
"@capybara-hq/capybara": patch
---

Match Docker Compose named IPC volumes to the six personal store slots. Each store
requires its own read-only volume. Only the IPC initializer accepts the six explicit
writable slot declarations, with matching local mounts and verified volume inventory.
