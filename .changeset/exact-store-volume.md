---
"@capybara-hq/capybara": patch
---

Recognize the exact read-only named IPC volume declaration for each personal store
service when Docker Compose reports it in Binds. Keep writable initializer declarations
blocked.
