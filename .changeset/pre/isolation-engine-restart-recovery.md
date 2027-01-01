---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Mount the dedicated isolation Engine's socket subdirectory read-only (`CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR`) and preserve it across systemd restarts (`RuntimeDirectoryPreserve=yes`) so `extension-engine-guard` recovers automatically without restarting after a dedicated Engine restart (#2410). Verify the Engine socket directory ownership/permissions at guard startup, re-verify socket type, root UID, GID and permissions before every Engine connection, log single-transition disconnect/reconnect events on explicit connection failures, and extend `@capybara-hq/testing` production-engine path guards to `CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR`.
