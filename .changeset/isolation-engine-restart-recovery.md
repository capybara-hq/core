---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
---

Mount the dedicated isolation Engine's socket subdirectory read-only (`CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR`) and preserve it across systemd restarts (`RuntimeDirectoryPreserve=yes`) so `extension-engine-guard` recovers automatically without restarting after a dedicated Engine restart (#2410). Re-verify the Engine socket directory at guard startup and socket type, UID, GID and permissions before every Engine connection, log single-transition disconnect/reconnect events, and reconcile stale sandbox reservations against live Engine containers after reconnect.
